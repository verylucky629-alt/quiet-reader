# 조용한 책장 (Quiet Reader)

순백 무채색의 웹 PDF 하이라이트 리더입니다. 문장을 드래그해서 **회색 3단계** 형광펜을 칠하고, 메모를 달고, 노션에 붙일 텍스트로 복사하고, JSON으로 백업합니다. 책과 하이라이트는 브라우저(IndexedDB)에 저장되므로 새로고침하거나 앱을 껐다 켜도 그대로 남습니다.

라이브: https://verylucky629-alt.github.io/quiet-reader/

## 기능

- **내 서재**: PDF 드래그 앤 드롭 또는 파일 선택 → IndexedDB에 영구 저장, 표지·쪽수·진도율 표시, 제목 수정, 책 삭제
- **리더**: pdf.js(5.7.284, `vendor/`에 내장)로 렌더링, 텍스트 레이어 선택 → 바로 뜨는 `회색 하이라이트` / `메모와 함께` 툴바, 회색 3단계(`#E5E7EB` / `#D1D5DB` / `#CBD5E1`), 줌(−/＋/폭 맞춤, 50~300%), 페이지 이동(이전/다음/번호 입력, ←/→ 키), 마지막 페이지 자동 저장·이어 읽기
- **하이라이트 모아보기 드로어**: 페이지순 목록, 클릭하면 그 위치로 점프, 메모 수정·삭제, 노션용 마크다운 복사, JSON 백업 내보내기·가져오기
- **글꼴**: Gaegu(기본, 동글동글 손글씨), Dongle, Jua, Gowun Dodum 중 선택 (브라우저에 저장)
- **테마**: 밝게 / 어둡게 / 자동
- **Cloudflare 동기화(선택)**: Worker + D1에 하이라이트와 읽은 위치를 백업·병합. 설정 모달에 API 주소와 토큰을 넣으면 켜집니다. `workers/` 참고.

## 로컬에서 열기

```bash
python3 -m http.server 8000
# http://localhost:8000
```

## 파일

```
index.html          화면 구조
styles.css          순백·연회색·먹색 무채색 스타일
app.js              서재, 리더, 하이라이트, 드로어, 동기화 모달
db.js               IndexedDB (books / files / highlights)
sync.js             Cloudflare Worker 동기화 어댑터
vendor/pdfjs/       pdf.js 5.7.284 빌드 + cmaps + standard_fonts
workers/            Cloudflare Worker + D1 스키마 + wrangler 설정 + 배포 안내
manifest.webmanifest, icon.svg
```

## 데이터

| 저장소 | 내용 |
| --- | --- |
| `books` | 책 메타데이터(제목, 쪽수, 마지막으로 읽은 쪽, 표지, deleted) |
| `files` | PDF 원본 ArrayBuffer |
| `highlights` | 페이지, 정규화 좌표(0~1 비율 4개), 문장, 메모, 회색 농도, deleted |

JSON 백업은 책 메타데이터와 하이라이트만 담습니다(PDF 원본은 제외). 백업을 다른 기기에서 가져오면 파일 없는 책이 서재에 생기고, 같은 제목의 PDF를 담으면 하이라이트가 그대로 이어집니다.

## Cloudflare 동기화 켜기

`workers/README.md`의 네 줄이면 됩니다. 요약하면 `wrangler d1 create quiet-reader-db` → `schema.sql` 적용 → `wrangler secret put SYNC_TOKEN` → `wrangler deploy`. 그 다음 앱의 **동기화** 모달에 주소와 토큰을 넣고 **지금 동기화**를 누릅니다. 이 저장소가 배포된 시점에는 Cloudflare 계정 토큰이 없어 Worker는 아직 배포되지 않은 상태입니다(프론트엔드는 로컬 저장만으로 완전히 동작).
