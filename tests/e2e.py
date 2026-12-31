#!/usr/bin/env python3
"""조용한 책장 · 클라우드(R2 + 로그인) 전체 E2E 테스트

- 로컬 목(mock) Worker(tests/mock-worker.mjs: 실제 workers/src/index.js + 가짜 D1/R2)를 띄우고
- 정적 서버(python http.server)로 앱을 제공한 뒤 Playwright(Chromium)로

  1) 기기 A(데스크톱): 회원가입 → 로그인 → PDF 업로드 → R2 업로드 → 2쪽 이동
     → 회색 하이라이트 + 메모 → 지금 동기화
  2) 기기 B(새 브라우저 컨텍스트 = 빈 IndexedDB): 같은 계정 로그인 → 동기화
     → 클라우드 배지 카드 복원 → 책 열기(R2에서 PDF 자동 다운로드)
     → 2쪽·하이라이트·메모 동일 복원
  3) 기기 B 모바일 뷰포트로 같은 흐름 + 스크린샷
  4) 기기 C(비로그인 로컬 모드 회귀): 담기·읽기·하이라이트·새로고침 유지
  5) 콘솔 에러 0건

를 검증한다.

사용:
  python3 tests/e2e.py --pdf "/workspace/attachments/2026-12-31/비참한 날엔 스피노자.pdf" \
      --screenshots /workspace/handoffs/☁️-quiet-reader-r2-로그인-업그레이드/screenshots
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
NODE = os.environ.get("NODE_BIN") or shutil.which("node") or "/workspace/work/tools/node/bin/node"
# 이 작업 환경의 Chromium 은 시스템에 없는 공유 라이브러리를 .libs 에 풀어 두었다
_LIBS = "/workspace/.libs/root/usr/lib/x86_64-linux-gnu"
if Path(_LIBS).is_dir():
    os.environ["LD_LIBRARY_PATH"] = _LIBS + ((":" + os.environ["LD_LIBRARY_PATH"]) if os.environ.get("LD_LIBRARY_PATH") else "")
STATIC_PORT = int(os.environ.get("E2E_STATIC_PORT", "8123"))
WORKER_PORT = int(os.environ.get("E2E_WORKER_PORT", "8787"))
APP = f"http://127.0.0.1:{STATIC_PORT}/"
WORKER = f"http://127.0.0.1:{WORKER_PORT}"

EMAIL = "reader@example.com"
PASSWORD = "spinoza-1234"
NOTE = "자연은 신이다. 첫 메모."

results = []
console_errors = []
# 일부러 틀린 로그인(401)을 시험하는 동안 브라우저가 네트워크 탭에 찍는 콘솔 한 줄만 "예상됨"으로 표시한다.
expected_console = []


def expect_console_error(fragment):
    expected_console.append(fragment)


def check(name, cond, detail=""):
    ok = bool(cond)
    results.append((name, ok, detail))
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail and not ok else ""), flush=True)
    return ok


def wait_http(url, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        try:
            with urllib.request.urlopen(url, timeout=2) as r:
                if r.status < 500:
                    return True
        except Exception:
            time.sleep(0.2)
    return False


def mock_state():
    with urllib.request.urlopen(WORKER + "/__mock/state", timeout=5) as r:
        return json.loads(r.read().decode("utf-8"))


def idb_all(page, store):
    return page.evaluate(
        """async (store) => {
            return await new Promise((resolve, reject) => {
              const req = indexedDB.open('quiet-reader');
              req.onerror = () => reject(req.error);
              req.onsuccess = () => {
                const db = req.result;
                const tx = db.transaction(store, 'readonly');
                const r = tx.objectStore(store).getAll();
                r.onsuccess = () => resolve(r.result);
                r.onerror = () => reject(r.error);
              };
            });
          }""",
        store,
    )


def idb_file_meta(page):
    return page.evaluate(
        """async () => {
            return await new Promise((resolve, reject) => {
              const req = indexedDB.open('quiet-reader');
              req.onerror = () => reject(req.error);
              req.onsuccess = () => {
                const db = req.result;
                const tx = db.transaction('files', 'readonly');
                const r = tx.objectStore('files').getAll();
                r.onsuccess = () => resolve(r.result.map((f) => ({ bookId: f.bookId, byteLength: f.data && f.data.byteLength ? f.data.byteLength : -1 })));
                r.onerror = () => reject(r.error);
              };
            });
          }"""
    )


def cloud_cfg(page):
    raw = page.evaluate("() => localStorage.getItem('qr-cloud-v1')")
    return json.loads(raw) if raw else None


def attach_errors(page, label):
    def on_console(msg):
        if msg.type == "error":
            txt = msg.text
            for i, frag in enumerate(expected_console):
                if frag in txt:
                    expected_console.pop(i)
                    print(f"  (예상된 콘솔 오류: {txt})", flush=True)
                    return
            console_errors.append({"where": label, "kind": "console", "text": txt})

    page.on("console", on_console)
    page.on("pageerror", lambda exc: console_errors.append({"where": label, "kind": "pageerror", "text": str(exc)}))
    page.on("requestfailed", lambda req: console_errors.append({"where": label, "kind": "requestfailed", "text": f"{req.method} {req.url} {req.failure}"}))


def wait_selector(page, sel, timeout=20000):
    page.wait_for_selector(sel, state="visible", timeout=timeout)


def wait_status_contains(page, text, timeout=30000):
    page.wait_for_function(
        "(text) => { const el = document.getElementById('syncStatus'); return el && el.textContent.includes(text); }",
        arg=text,
        timeout=timeout,
    )


def wait_reader_page(page, page_no, timeout=30000, need_text=False):
    page.wait_for_selector("#readerView", state="visible", timeout=timeout)
    page.wait_for_function(
        "(n) => { const el = document.getElementById('pageInput'); return el && el.value === String(n) && document.getElementById('stageNote').hidden; }",
        arg=page_no,
        timeout=timeout,
    )
    if need_text:
        # 텍스트 레이어 스팬이 그려질 때까지 (표지 페이지는 텍스트가 없음)
        page.wait_for_function("() => document.querySelectorAll('#textLayer span').length > 0", timeout=timeout)


def select_text_and_open_toolbar(page):
    info = page.evaluate(
        """() => {
            const layer = document.getElementById('textLayer');
            const spans = [...layer.querySelectorAll('span')].filter((s) => s.textContent.trim().length >= 8);
            if (!spans.length) return { ok: false, reason: 'no spans' };
            const span = spans[Math.min(2, spans.length - 1)];
            const range = document.createRange();
            range.selectNodeContents(span);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            return { ok: true, text: span.textContent.trim() };
          }"""
    )
    page.wait_for_selector("#selToolbar", state="visible", timeout=8000)
    return info


def open_modal(page):
    page.click("#btnSync")
    page.wait_for_selector("#syncModal", state="visible", timeout=8000)


def close_modal(page):
    page.click("#syncModal [data-close-modal]")
    page.wait_for_selector("#syncModal", state="hidden", timeout=5000)


def login_or_signup(page, mode="login"):
    open_modal(page)
    page.fill("#cloudUrl", WORKER)
    page.click("#btnCloudUrlSave")
    if mode == "signup":
        page.click('[data-authtab="signup"]')
    else:
        page.click('[data-authtab="login"]')
    page.fill("#cloudEmail", EMAIL)
    page.fill("#cloudPassword", PASSWORD)
    page.click("#btnCloudAuthSubmit")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pdf", default="/workspace/attachments/2026-12-31/비참한 날엔 스피노자.pdf")
    ap.add_argument("--screenshots", default=str(ROOT / "tests" / "screenshots"))
    args = ap.parse_args()
    pdf = str(Path(args.pdf).resolve())
    shots = Path(args.screenshots)
    shots.mkdir(parents=True, exist_ok=True)
    pdf_size = Path(pdf).stat().st_size

    worker = subprocess.Popen([NODE, str(ROOT / "tests" / "mock-worker.mjs"), str(WORKER_PORT)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    static = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(STATIC_PORT), "--bind", "127.0.0.1"],
        cwd=str(ROOT),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        if not wait_http(WORKER + "/health"):
            raise RuntimeError("mock worker did not start: " + (worker.stdout.read() if worker.poll() is not None else ""))
        if not wait_http(APP):
            raise RuntimeError("static server did not start")
        with urllib.request.urlopen(urllib.request.Request(WORKER + "/__mock/reset", method="POST"), timeout=5) as r:
            r.read()

        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)

            # ═══════════════ 기기 A (데스크톱) ═══════════════
            ctx_a = browser.new_context(viewport={"width": 1280, "height": 900}, locale="ko-KR")
            page_a = ctx_a.new_page()
            attach_errors(page_a, "deviceA")
            page_a.goto(APP, wait_until="domcontentloaded")
            wait_selector(page_a, "#btnSync")

            # 로그인 전: 모달 첫 화면 (로그인/회원가입 탭)
            open_modal(page_a)
            page_a.screenshot(path=str(shots / "01_deviceA_login_modal_desktop.png"))
            page_a.click('[data-authtab="signup"]')
            page_a.fill("#cloudUrl", WORKER)
            page_a.click("#btnCloudUrlSave")
            page_a.fill("#cloudEmail", EMAIL)
            page_a.fill("#cloudPassword", PASSWORD)
            page_a.screenshot(path=str(shots / "02_deviceA_signup_modal_desktop.png"))
            page_a.click("#btnCloudAuthSubmit")
            wait_selector(page_a, "#cloudAccount", timeout=30000)
            email_text = page_a.text_content("#cloudAccountEmail")
            check("A: 회원가입 후 로그인 표시", email_text == EMAIL, email_text)
            wait_status_contains(page_a, "동기화됨", timeout=30000)
            cfg_a = cloud_cfg(page_a)
            check("A: 세션 토큰 저장", bool(cfg_a and cfg_a.get("token")), str(cfg_a))
            token_a = cfg_a["token"]
            close_modal(page_a)

            # PDF 담기 (업로드 진행률을 눈으로 보기 위해 CDP로 업로드 속도를 140KB/s로 제한)
            cdp_a = ctx_a.new_cdp_session(page_a)
            cdp_a.send("Network.enable")
            cdp_a.send("Network.emulateNetworkConditions", {"offline": False, "latency": 10, "downloadThroughput": -1, "uploadThroughput": 140 * 1024})
            page_a.set_input_files("#fileInput", pdf)
            page_a.wait_for_selector(".book-card", timeout=60000)
            title_a = page_a.text_content(".book-card .book-title")
            check("A: 책 제목", "스피노자" in (title_a or ""), title_a)

            # 로그인 상태이므로 백그라운드 R2 업로드: 카드 배지와 모달 진행률이 같이 오른다
            page_a.wait_for_function(
                "() => { const b = document.querySelector('.book-card .cover-badge'); return b && b.textContent.includes('올리는 중'); }",
                timeout=30000,
            )
            open_modal(page_a)
            page_a.wait_for_selector("#syncProgress", state="visible", timeout=15000)
            page_a.wait_for_function("() => { const p = document.getElementById('syncProgressPct'); return p && /[1-9][0-9]?%/.test(p.textContent); }", timeout=20000)
            label = page_a.text_content("#syncProgressLabel")
            pct = page_a.text_content("#syncProgressPct")
            check("A: 모달에 R2 업로드 진행률(%) 표시", "올리는 중" in label and "%" in pct, f"{label} / {pct}")
            page_a.screenshot(path=str(shots / "03a_deviceA_r2_upload_progress_desktop.png"))
            close_modal(page_a)
            page_a.wait_for_function(
                "() => { const b = document.querySelector('.book-card .cover-badge'); return b && b.textContent.includes('R2 백업'); }",
                timeout=90000,
            )
            cdp_a.send("Network.emulateNetworkConditions", {"offline": False, "latency": 0, "downloadThroughput": -1, "uploadThroughput": -1})
            badge = page_a.text_content(".book-card .cover-badge")
            check("A: R2 업로드 완료 배지", "R2 백업" in badge, badge)
            page_a.screenshot(path=str(shots / "03_deviceA_library_r2_backup_desktop.png"))

            st = mock_state()
            check("A: 가짜 R2 버킷에 PDF 키 생성", len(st["r2"]) == 1 and st["r2"][0]["key"].endswith(".pdf") and st["r2"][0]["size"] == pdf_size, json.dumps(st["r2"], ensure_ascii=False))

            books_a = idb_all(page_a, "books")
            book_id = books_a[0]["id"]
            check("A: 로컬 책에 r2Key 기록", bool(books_a[0].get("r2Key")), json.dumps(books_a[0].get("r2Key")))

            # 책 열기 → 2쪽으로 이동
            page_a.click(".book-card")
            wait_reader_page(page_a, 1, timeout=60000)
            total = page_a.text_content("#pageTotal")
            check("A: 쪽수 159", total == "159", total)
            page_a.click("#btnNext")
            wait_reader_page(page_a, 2, need_text=True)
            check("A: 2쪽 이동", page_a.input_value("#pageInput") == "2")

            # 회색 하이라이트 + 메모
            sel = select_text_and_open_toolbar(page_a)
            check("A: 문장 선택 툴바 표시", sel.get("ok") is True, str(sel))
            page_a.click("#btnHlNote")
            page_a.wait_for_selector("#notePop", state="visible", timeout=5000)
            page_a.fill("#notePopText", NOTE)
            page_a.click("#notePopSave")
            page_a.wait_for_function("() => document.querySelectorAll('#hlLayer .hl-rect').length > 0", timeout=8000)
            check("A: 하이라이트 1개", page_a.text_content("#hlCount") == "1", page_a.text_content("#hlCount"))
            hls_a = idb_all(page_a, "highlights")
            hl_a = hls_a[0]
            check("A: 하이라이트 색·메모", hl_a["color"] == "grey1" and hl_a["note"] == NOTE and hl_a["page"] == 2, json.dumps(hl_a, ensure_ascii=False)[:200])
            check("A: 선택 문장 = 하이라이트 문장", sel.get("text", "").replace(" ", "") in hl_a["text"].replace(" ", "") or hl_a["text"] in sel.get("text", ""), sel.get("text", ""))
            page_a.screenshot(path=str(shots / "04_deviceA_reader_page2_highlight_desktop.png"))

            # 지금 동기화 (2쪽·하이라이트·메모 → D1) — 서재로 돌아가 모달에서
            page_a.click("#btnBack")
            page_a.wait_for_selector("#libraryView", state="visible", timeout=8000)
            page_a.wait_for_selector("#readerView", state="hidden", timeout=8000)
            page_a.wait_for_selector(".book-card", timeout=8000)
            check("A: 서재로 돌아오면 카드 진행률 2쪽", "2 / 159쪽" in (page_a.text_content(".book-card .book-meta") or ""), page_a.text_content(".book-card .book-meta"))
            open_modal(page_a)
            page_a.click("#btnSyncNow")
            wait_status_contains(page_a, "동기화됨", timeout=30000)
            page_a.wait_for_function("() => document.getElementById('syncProgress').hidden", timeout=30000)
            status_text = page_a.text_content("#syncStatus")
            check("A: 동기화 상태 문구", "하이라이트 1개" in status_text and "R2 PDF 1개" in status_text, status_text)
            page_a.screenshot(path=str(shots / "05_deviceA_sync_done_modal_desktop.png"))
            close_modal(page_a)

            # 서버에 실제로 올라갔는지 API로 직접 확인
            req = urllib.request.Request(WORKER + "/sync", method="POST", headers={"Authorization": "Bearer " + token_a, "Content-Type": "application/json"}, data=json.dumps({"books": [], "highlights": []}).encode())
            with urllib.request.urlopen(req, timeout=10) as r:
                server_a = json.loads(r.read().decode())
            sb = server_a["books"][0]
            sh = server_a["highlights"][0]
            check("서버: 책 lastPage=2 + r2Key", sb["lastPage"] == 2 and sb["r2Key"].endswith(f"/{book_id}.pdf") and sb["r2Key"] != f"/{book_id}.pdf", json.dumps(sb, ensure_ascii=False))
            check("서버: 하이라이트 메모 저장", sh["note"] == NOTE and sh["page"] == 2, json.dumps(sh, ensure_ascii=False)[:200])
            with urllib.request.urlopen(urllib.request.Request(WORKER + f"/books/{book_id}/pdf", headers={"Authorization": "Bearer " + token_a}), timeout=10) as r:
                pdf_head = r.read(5)
                check("서버: R2 PDF 스트림 200 + %PDF-", pdf_head == b"%PDF-", str(pdf_head))

            # ═══════════════ 기기 B (새 컨텍스트 = 빈 IndexedDB, 데스크톱) ═══════════════
            ctx_b = browser.new_context(viewport={"width": 1280, "height": 900}, locale="ko-KR")
            page_b = ctx_b.new_page()
            attach_errors(page_b, "deviceB")
            page_b.goto(APP, wait_until="domcontentloaded")
            wait_selector(page_b, "#btnSync")
            check("B: 처음엔 빈 서재", page_b.evaluate("() => document.querySelectorAll('.book-card').length") == 0)

            open_modal(page_b)
            page_b.fill("#cloudUrl", WORKER)
            page_b.click("#btnCloudUrlSave")
            page_b.click("#btnCloudTest")
            wait_status_contains(page_b, "연결됐어요", timeout=15000)
            check("B: 연결 확인 문구가 남아 있음", "R2" in (page_b.text_content("#syncStatus") or ""), page_b.text_content("#syncStatus"))
            page_b.click('[data-authtab="login"]')
            page_b.fill("#cloudEmail", EMAIL)
            page_b.fill("#cloudPassword", "wrong-password-1")
            expect_console_error("status of 401")
            page_b.click("#btnCloudAuthSubmit")
            wait_status_contains(page_b, "맞지 않아요", timeout=15000)
            check("B: 틀린 비밀번호 → 오류 문구 유지", page_b.is_visible("#cloudAuth") and page_b.text_content("#syncStatus").startswith("이메일 또는 비밀번호"))
            page_b.fill("#cloudPassword", PASSWORD)
            page_b.click("#btnCloudAuthSubmit")
            wait_selector(page_b, "#cloudAccount", timeout=30000)
            check("B: 로그인 표시", page_b.text_content("#cloudAccountEmail") == EMAIL)
            wait_status_contains(page_b, "동기화됨", timeout=30000)
            page_b.wait_for_function("() => document.getElementById('syncProgress').hidden", timeout=30000)
            page_b.screenshot(path=str(shots / "06_deviceB_sync_done_modal_desktop.png"))
            close_modal(page_b)

            page_b.wait_for_selector(".book-card", timeout=10000)
            badge_b = page_b.text_content(".book-card .cover-badge")
            meta_b = page_b.text_content(".book-card .book-meta")
            title_b = page_b.text_content(".book-card .book-title")
            check("B: '☁ 클라우드' 배지 카드", "클라우드" in badge_b and "R2" not in badge_b, badge_b)
            check("B: 제목 복원", title_b == title_a, title_b)
            check("B: 2 / 159쪽 진행률 복원", "2 / 159쪽" in meta_b, meta_b)
            has_cover = page_b.evaluate("() => { const img = document.querySelector('.book-card .cover img'); return !!(img && img.src.startsWith('data:image/')); }")
            check("B: 표지 썸네일 복원", has_cover)
            files_b = idb_all(page_b, "files")
            check("B: 열기 전에는 PDF 파일 없음(클라우드 전용)", len(files_b) == 0)
            page_b.screenshot(path=str(shots / "07_deviceB_library_cloud_badge_desktop.png"))

            # 책 열기 → R2 자동 다운로드 → 2쪽·하이라이트·메모 복원 (다운로드 진행 배지를 보려고 160KB/s로 제한)
            cdp_b = ctx_b.new_cdp_session(page_b)
            cdp_b.send("Network.enable")
            cdp_b.send("Network.emulateNetworkConditions", {"offline": False, "latency": 10, "downloadThroughput": 160 * 1024, "uploadThroughput": -1})
            t0 = time.time()
            page_b.click(".book-card")
            page_b.wait_for_function(
                "() => { const b = document.querySelector('.book-card .cover-badge'); return b && b.textContent.includes('내려받는 중'); }",
                timeout=15000,
            )
            badge_dl = page_b.text_content(".book-card .cover-badge")
            check("B: R2 다운로드 진행 배지", "내려받는 중" in badge_dl, badge_dl)
            page_b.screenshot(path=str(shots / "07b_deviceB_downloading_desktop.png"))
            wait_reader_page(page_b, 2, timeout=60000, need_text=True)
            cdp_b.send("Network.emulateNetworkConditions", {"offline": False, "latency": 0, "downloadThroughput": -1, "uploadThroughput": -1})
            dl_secs = time.time() - t0
            check("B: 책을 누르면 R2에서 받아 2쪽으로 바로 열림", page_b.input_value("#pageInput") == "2", f"{dl_secs:.1f}s")
            check("B: 쪽수 159", page_b.text_content("#pageTotal") == "159")
            page_b.wait_for_function("() => document.querySelectorAll('#hlLayer .hl-rect').length > 0", timeout=8000)
            check("B: 하이라이트 개수 1", page_b.text_content("#hlCount") == "1", page_b.text_content("#hlCount"))

            hls_b = idb_all(page_b, "highlights")
            hl_b = hls_b[0]
            same = (
                hl_b["id"] == hl_a["id"]
                and hl_b["text"] == hl_a["text"]
                and hl_b["note"] == hl_a["note"]
                and hl_b["color"] == hl_a["color"]
                and hl_b["page"] == hl_a["page"]
                and hl_b["rects"] == hl_a["rects"]
            )
            check("B: 하이라이트·메모·좌표 100% 동일", same, json.dumps(hl_b, ensure_ascii=False)[:200])

            file_meta_b = idb_file_meta(page_b)
            check("B: 내려받은 PDF가 IndexedDB에 캐시됨", len(file_meta_b) == 1 and file_meta_b[0]["bookId"] == book_id and file_meta_b[0]["byteLength"] == pdf_size, str(file_meta_b))
            books_b = idb_all(page_b, "books")
            check("B: 책 행 hasFile=true · lastPage=2", books_b[0].get("hasFile") is True and books_b[0].get("lastPage") == 2, json.dumps({k: books_b[0].get(k) for k in ("hasFile", "lastPage", "r2Key")}))

            # 드로어에서 메모 확인
            page_b.click("#btnDrawer")
            page_b.wait_for_selector(".hl-item", timeout=5000)
            quote = page_b.text_content(".hl-item .hl-quote")
            note = page_b.text_content(".hl-item .hl-note")
            check("B: 드로어 문장 일치", quote == hl_a["text"], quote)
            check("B: 드로어 메모 일치", note == NOTE, note)
            page_b.wait_for_timeout(450)  # 드로어 슬라이드 애니메이션 끝난 뒤 촬영
            page_b.screenshot(path=str(shots / "08_deviceB_reader_highlight_drawer_desktop.png"))
            page_b.click("#btnDrawerClose")
            page_b.wait_for_selector("#toast", state="hidden", timeout=6000)
            page_b.screenshot(path=str(shots / "09_deviceB_reader_page2_restored_desktop.png"))

            # 뒤로 → 이제 '☁ R2 백업' 배지 (로컬 캐시됨)
            page_b.click("#btnBack")
            page_b.wait_for_selector("#libraryView", state="visible", timeout=8000)
            page_b.wait_for_selector("#readerView", state="hidden", timeout=8000)
            page_b.wait_for_function(
                "() => { const b = document.querySelector('.book-card .cover-badge'); return b && b.textContent.includes('R2 백업'); }",
                timeout=8000,
            )
            page_b.wait_for_selector("#toast", state="hidden", timeout=6000)
            check("B: 내려받은 뒤 카드가 'R2 백업' 배지", True)
            page_b.screenshot(path=str(shots / "10_deviceB_library_cached_desktop.png"))

            # ═══════════════ 기기 B 모바일 뷰포트 (새 컨텍스트) ═══════════════
            ctx_m = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale="ko-KR")
            page_m = ctx_m.new_page()
            attach_errors(page_m, "deviceMobile")
            page_m.goto(APP, wait_until="domcontentloaded")
            wait_selector(page_m, "#btnSync")
            page_m.click("#btnSync")
            page_m.wait_for_selector("#syncModal", state="visible")
            page_m.screenshot(path=str(shots / "11_mobile_login_modal.png"))
            page_m.fill("#cloudUrl", WORKER)
            page_m.click("#btnCloudUrlSave")
            page_m.fill("#cloudEmail", EMAIL)
            page_m.fill("#cloudPassword", PASSWORD)
            page_m.click("#btnCloudAuthSubmit")
            wait_selector(page_m, "#cloudAccount", timeout=30000)
            wait_status_contains(page_m, "동기화됨", timeout=30000)
            page_m.wait_for_function("() => document.getElementById('syncProgress').hidden", timeout=30000)
            page_m.screenshot(path=str(shots / "12_mobile_sync_done_modal.png"))
            close_modal(page_m)
            page_m.wait_for_selector(".book-card", timeout=10000)
            badge_m = page_m.text_content(".book-card .cover-badge")
            check("모바일: '☁ 클라우드' 배지", "클라우드" in badge_m, badge_m)
            topbar_ok = page_m.evaluate("""() => {
                const tb = document.querySelector('.topbar');
                const name = document.querySelector('.brand-name');
                const add = document.getElementById('btnAdd');
                const r = add.getBoundingClientRect();
                return { scroll: tb.scrollWidth, inner: window.innerWidth, nameH: Math.round(name.getBoundingClientRect().height), addRight: Math.round(r.right), addW: Math.round(r.width) };
              }""")
            check("모바일: 상단바가 화면 안에 한 줄로", topbar_ok["scroll"] <= topbar_ok["inner"] + 1 and topbar_ok["addRight"] <= topbar_ok["inner"] and topbar_ok["nameH"] < 40, json.dumps(topbar_ok))
            page_m.wait_for_selector("#toast", state="hidden", timeout=6000)
            page_m.screenshot(path=str(shots / "13_mobile_library_cloud_badge.png"))
            page_m.click(".book-card")
            wait_reader_page(page_m, 2, timeout=60000, need_text=True)
            page_m.wait_for_function("() => document.querySelectorAll('#hlLayer .hl-rect').length > 0", timeout=8000)
            check("모바일: R2 다운로드 후 2쪽·하이라이트 복원", page_m.text_content("#hlCount") == "1")
            page_m.wait_for_selector("#toast", state="hidden", timeout=6000)
            page_m.screenshot(path=str(shots / "14_mobile_reader_page2_restored.png"))

            # ═══════════════ 기기 C (비로그인 로컬 모드 회귀) ═══════════════
            state_before = mock_state()
            ctx_c = browser.new_context(viewport={"width": 1280, "height": 900}, locale="ko-KR")
            page_c = ctx_c.new_page()
            attach_errors(page_c, "deviceC-local")
            page_c.goto(APP, wait_until="domcontentloaded")
            wait_selector(page_c, "#btnSync")
            check("C: 로그인 전 클라우드 점 숨김", page_c.evaluate("() => document.getElementById('cloudDot').hidden === true"))
            open_modal(page_c)
            check("C: 로그인 전 상태 문구", "이 기기에만" in (page_c.text_content("#syncStatus") or ""), page_c.text_content("#syncStatus"))
            close_modal(page_c)
            page_c.set_input_files("#fileInput", pdf)
            page_c.wait_for_selector(".book-card", timeout=60000)
            check("C: 비로그인 카드에는 클라우드 배지 없음", page_c.evaluate("() => document.querySelector('.cover-badge') === null"))
            page_c.wait_for_selector(".book-card .cover img", timeout=10000)
            page_c.click(".book-card")
            wait_reader_page(page_c, 1, timeout=60000)
            check("C: 로컬 PDF 열림(1쪽)", page_c.input_value("#pageInput") == "1" and page_c.text_content("#pageTotal") == "159")
            page_c.click("#btnNext")
            wait_reader_page(page_c, 2, need_text=True)
            sel_c = select_text_and_open_toolbar(page_c)
            check("C: 문장 선택", sel_c.get("ok") is True)
            page_c.click("#btnHlQuick")
            page_c.wait_for_function("() => document.querySelectorAll('#hlLayer .hl-rect').length > 0", timeout=8000)
            check("C: 회색 하이라이트 생성", page_c.text_content("#hlCount") == "1")
            page_c.screenshot(path=str(shots / "15_local_only_reader_desktop.png"))
            # 새로고침 후에도 로컬 저장 유지 + 비로그인 동작
            page_c.reload(wait_until="domcontentloaded")
            wait_reader_page(page_c, 2, timeout=30000, need_text=True)
            page_c.wait_for_function("() => document.querySelectorAll('#hlLayer .hl-rect').length > 0", timeout=8000)
            check("C: 새로고침 후 2쪽·하이라이트 유지", page_c.text_content("#hlCount") == "1")
            page_c.click("#btnBack")
            page_c.wait_for_selector(".book-card", timeout=8000)
            check("C: 로컬 서재 1권 유지", page_c.evaluate("() => document.querySelectorAll('.book-card').length") == 1)
            state_after = mock_state()
            check("C: 로컬 모드는 서버에 아무것도 보내지 않음", state_after["counts"] == state_before["counts"] and state_after["r2"] == state_before["r2"], f"{state_before['counts']} -> {state_after['counts']}")

            ctx_a.close(); ctx_b.close(); ctx_m.close(); ctx_c.close()
            browser.close()
    finally:
        for p in (worker, static):
            try:
                p.terminate()
                p.wait(timeout=5)
            except Exception:
                try:
                    p.kill()
                except Exception:
                    pass

    check("콘솔 에러 0건", len(console_errors) == 0, json.dumps(console_errors, ensure_ascii=False)[:1200])

    passed = sum(1 for _, ok, _ in results if ok)
    failed = [(n, d) for n, ok, d in results if not ok]
    print(f"\n==== E2E: {passed}/{len(results)} passed ====")
    for n, d in failed:
        print("FAILED:", n, "->", d)
    if console_errors:
        print("CONSOLE ERRORS:", json.dumps(console_errors, ensure_ascii=False, indent=1)[:2000])
    print("screenshots:", shots)
    sys.exit(0 if not failed else 1)


if __name__ == "__main__":
    main()
