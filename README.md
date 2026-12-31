# 조용한 책장 (Quiet Reader)

순백 무채색의 웹 PDF 하이라이트 리더입니다. 문장을 드래그해서 **회색 3단계** 형광펜을 칠하고, 메모를 달고, 노션에 붙일 텍스트로 복사하고, JSON으로 백업합니다. 책과 하이라이트는 브라우저(IndexedDB)에 저장되므로 새로고침하거나 앱을 껐다 켜도 그대로 남습니다.

**클라우드 로그인(계정/세션)** 을 쓰면 같은 계정으로 로그인한 폰·아이패드·맥북 어디서든 **PDF 원본(R2)** 과 **책 목록·표지·마지막 읽은 쪽·하이라이트·메모(D1)** 가 그대로 이어집니다. 로그인하지 않으면 예전처럼 이 기기의 IndexedDB만으로 100% 동작합니다.

라이브: https://verylucky629-alt.github.io/quiet-reader/

## 기능

- **내 서재**: PDF 드래그 앤 드롭 또는 파일 선택 → IndexedDB에 영구 저장, 표지·쪽수·진도율 표시, 제목 수정, 책 삭제
- **리더**: pdf.js(5.7.284, `vendor/`에 내장)로 렌더링, 텍스트 레이어 선택 → 바로 뜨는 `회색 하이라이트` / `메모와 함께` 툴바, 회색 3단계(`#E5E7EB` / `#D1D5DB` / `#CBD5E1`), 줌(−/＋/폭 맞춤, 50~300%), 페이지 이동(이전/다음/번호 입력, ←/→ 키), 마지막 페이지 자동 저장·이어 읽기
- **하이라이트 모아보기 드로어**: 페이지순 목록, 클릭하면 그 위치로 점프, 메모 수정·삭제, 노션용 마크다운 복사, JSON 백업 내보내기·가져오기
- **클라우드 로그인 / 동기화(선택)**: 상단 `클라우드` 버튼 → Worker 주소 · 이메일/비밀번호 **로그인 / 회원가입** → `지금 동기화`
  - 로그인한 채 새 PDF를 담으면 메타는 D1로, **PDF 원본은 R2로 백그라운드 업로드**되고 카드에 `☁ R2 백업` 배지가 붙습니다.
  - 다른 기기에서 로그인해 동기화하면 아직 이 기기에 없는 책은 `☁ 클라우드` 배지로 보이고, 누르면 **R2에서 PDF를 자동으로 내려받아 IndexedDB에 캐시**한 뒤 마지막 읽은 쪽·하이라이트·메모를 그대로 엽니다.
  - 모달에 R2 업로드/다운로드 진행률과 마지막 동기화 시각이 표시됩니다.
- **글꼴**: Gaegu(기본, 동글동글 손글씨), Dongle, Jua, Gowun Dodum 중 선택 (브라우저에 저장)
- **테마**: 밝게 / 어둡게 / 자동

## 로컬에서 열기

```bash
python3 -m http.server 8000
# http://localhost:8000
```

## 파일

```
index.html          화면 구조
styles.css          순백·연회색·먹색 무채색 스타일
app.js              서재, 리더, 하이라이트, 드로어, 클라우드 로그인/동기화
db.js               IndexedDB (books / files / highlights)
sync.js             클라우드 어댑터 (계정·세션, /sync, R2 PDF 업로드·다운로드)
vendor/pdfjs/       pdf.js 5.7.284 빌드 + cmaps + standard_fonts
workers/            Cloudflare Worker + D1/R2 스키마 + wrangler 설정 + 배포 안내
tests/              Worker API 테스트(node --test), 목 Worker, 전체 E2E(Playwright)
manifest.webmanifest, icon.svg
```

## 데이터

| 저장소 | 내용 |
| --- | --- |
| `books` (IndexedDB·D1) | 책 메타데이터(제목, 저자, 쪽수, 마지막으로 읽은 쪽, 표지 썸네일, `r2Key`·`fileSize`, deleted) |
| `files` (IndexedDB) / R2 `BOOKS_BUCKET` | PDF 원본 ArrayBuffer. 로그인 상태에서는 R2 `{user_id}/{book_id}.pdf`에 사본 |
| `highlights` (IndexedDB·D1) | 페이지, 정규화 좌표(0~1 비율 4개), 문장, 메모, 회색 농도, deleted |
| `users` · `sessions` (D1) | 이메일, PBKDF2-SHA256 해시·솔트, 세션 토큰 SHA-256 해시·만료 시각 |

JSON 백업은 책 메타데이터와 하이라이트만 담습니다(PDF 원본은 제외). 백업을 다른 기기에서 가져오면 파일 없는 책이 서재에 생기고, 같은 제목의 PDF를 담으면 하이라이트가 그대로 이어집니다.

## Cloudflare 클라우드 켜기

`workers/README.md`의 다섯 줄이면 됩니다. 요약하면 `wrangler login` → `wrangler d1 create quiet-reader-db` → `wrangler r2 bucket create quiet-reader-books` → `schema.sql` 적용 → `cd workers && wrangler deploy`. 그다음 앱의 **클라우드** 모달에 Worker 주소를 넣고 **회원가입**으로 계정을 만듭니다. 이 저장소가 배포된 시점에는 Cloudflare 계정 토큰이 없어 Worker/R2는 아직 실제로 배포되지 않은 상태입니다(프론트엔드는 로컬 저장만으로 완전히 동작).

## 테스트

```bash
# Worker API 계약 테스트 (가짜 D1=node:sqlite, 가짜 R2=메모리, workers/src/index.js 를 그대로 실행)
node --test tests/worker-api.test.mjs

# 전체 E2E (목 Worker + 정적 서버 + Playwright Chromium: 기기 A/B/모바일/비로그인 로컬 회귀)
python3 tests/e2e.py --pdf "/경로/비참한 날엔 스피노자.pdf" --screenshots "/경로/스크린샷폴더"
```
