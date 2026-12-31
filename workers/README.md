# 조용한 책장 클라우드 서버 (Worker + D1 + R2)

앱은 이 서버 없이도 100% 혼자 동작합니다(IndexedDB). 이 Worker를 배포하면 **같은 계정으로 로그인한 모든 기기**에서

- PDF 원본 파일 → Cloudflare **R2** (`{user_id}/{book_id}.pdf`)
- 책 목록·제목·표지·마지막 읽은 쪽 → **D1** `books`
- 회색 하이라이트·메모 → **D1** `highlights`
- 계정과 로그인 세션 → **D1** `users` / `sessions`

가 그대로 이어집니다.

## 배포: 처음 한 번, 다섯 줄

Node.js가 있는 터미널에서, 이 저장소의 루트에서:

```bash
npm install -g wrangler        # 1. wrangler 설치 (한 번만)
wrangler login                 # 2. Cloudflare 계정으로 브라우저 로그인
wrangler d1 create quiet-reader-db      # 3. D1 만들기 → 출력된 database_id 를 workers/wrangler.toml 에 붙여넣기
wrangler r2 bucket create quiet-reader-books   # 4. R2 버킷 만들기
wrangler d1 execute quiet-reader-db --remote --file=./workers/schema.sql   # 5. 테이블 만들기
```

그다음 Worker를 올립니다.

```bash
cd workers && wrangler deploy
```

배포가 끝나면 `https://quiet-reader-sync.<내 계정>.workers.dev` 주소가 출력됩니다.

> **R2를 처음 쓰는 계정이라면** Cloudflare 대시보드 → R2 Object Storage 에서 한 번만 R2를 활성화해야 합니다(무료 한도 10GB 저장·월 100만 읽기·100만 쓰기, 활성화 시 결제수단 등록을 요구하지만 한도 안에서는 과금되지 않습니다).
> `database_id` 를 `REPLACE_WITH_YOUR_D1_DATABASE_ID` 그대로 두면 deploy 가 실패하니 꼭 바꿔 주세요.

### 예전 SYNC_TOKEN 버전을 이미 배포했다면

이 업그레이드에서 `SYNC_TOKEN` 없이 계정/세션 로그인으로 바뀌고 테이블 구조도 바뀌었습니다(`user_id` 추가, `rects` → `rects_json`, `cover`/`r2_key`/`file_size` 추가). 예전 `schema.sql` 로 만든 D1이 있다면 새 스키마가 `IF NOT EXISTS` 로는 바뀌지 않으니, 한 번 비우고 다시 만드세요.

```bash
wrangler d1 execute quiet-reader-db --remote --command "DROP TABLE IF EXISTS highlights; DROP TABLE IF EXISTS books; DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS users;"
wrangler d1 execute quiet-reader-db --remote --file=./workers/schema.sql
```

## 앱에서 연결

1. 조용한 책장 상단의 **클라우드** 버튼을 누릅니다.
2. **Worker 서버 주소**에 위 `*.workers.dev` 주소를 넣고 **주소 저장**.
3. **회원가입** 탭에서 이메일과 8자 이상 비밀번호로 계정을 만듭니다(자동으로 로그인되고 바로 동기화됩니다).
4. 다른 기기(폰·아이패드·맥북)에서 같은 주소로 **로그인**만 하면 서재와 하이라이트가 따라오고, 아직 기기에 없는 책 카드에는 `☁ 클라우드` 배지가 붙습니다. 그 책을 누르면 R2에서 PDF 원본을 자동으로 내려받아 이 기기 저장소(IndexedDB)에 캐시한 뒤 마지막 읽은 쪽과 하이라이트를 그대로 엽니다.
5. 로그인한 채 새 PDF를 담으면 책 메타는 D1로, PDF 원본은 R2로 **백그라운드 업로드**되고, 끝나면 카드에 `☁ R2 백업` 배지가 붙습니다.

로그아웃하거나 로그인하지 않으면 예전과 똑같이 이 기기의 IndexedDB만으로 동작합니다.

## API

모든 JSON 응답은 `no-store`, CORS는 모든 출처 허용(`Authorization` 헤더 허용). 권한은 Bearer 세션 토큰으로만 판단합니다.

| 요청 | 인증 | 설명 |
| --- | --- | --- |
| `GET /health` | 없음 | `{ ok, service: "quiet-reader-sync", accounts: true, r2, d1, time }` |
| `POST /auth/signup` | 없음 | `{ email, password }` → `201 { ok, user, token, expiresAt }`. 중복 이메일 `409 email_taken`, 형식 오류 `400 invalid_email`, 8자 미만 `400 weak_password` |
| `POST /auth/login` | 없음 | `{ email, password }` → `{ ok, user, token, expiresAt }`. 틀리면 `401 invalid_credentials` |
| `POST /auth/logout` | Bearer | 이 토큰의 세션 삭제 → `{ ok: true }` |
| `GET /auth/me` | Bearer | `{ ok, user: { id, email, createdAt }, expiresAt }` |
| `POST /sync` | Bearer | 본문 `{ books, highlights }` 를 내 계정 범위에서 `updatedAt` 기준 last-write-wins로 합치고 **내** 전체 목록 `{ ok, serverTime, books, highlights }` 를 돌려줍니다 |
| `PUT /books/:id/pdf` | Bearer | 본문은 PDF 바이너리(`Content-Type: application/pdf`). 50MB 이하, `%PDF-` 매직 확인. R2 키 `{user_id}/{book_id}.pdf` 에 저장하고 `books.r2_key`·`file_size` 갱신 → `{ ok, bookId, r2Key, fileSize, sha256 }` |
| `GET /books/:id/pdf` | Bearer | R2에서 내 PDF를 `application/pdf` 로 스트리밍(`Content-Length` 포함) |
| `DELETE /books/:id/pdf` | Bearer | R2에서 내 PDF 삭제, `r2_key` 비움 |

- `PUT` 은 책 메타가 먼저 D1에 있어야 합니다(`404 book_not_found`). 앱은 메타 동기화 → PDF 업로드 순서로 부릅니다.
- 다른 계정의 책 id 로 `/sync` 나 `/books/:id/pdf` 를 불러도 그 계정의 데이터는 보이지 않고 `404 book_not_found`/빈 목록만 돌아옵니다.
- 삭제는 `deleted: 1` 표시로 기기끼리 전파됩니다. R2 파일을 지우려면 `DELETE /books/:id/pdf` 를 부르세요.

## 보안

- 비밀번호: Web Crypto **PBKDF2-SHA256, 100,000회**, 계정마다 랜덤 16바이트 솔트. D1에는 `password_hash`(base64)와 `password_salt`만 저장합니다.
- 세션: 랜덤 32바이트 토큰(base64url)을 발급하고 D1에는 **SHA-256 해시만** 저장합니다. 유효기간 60일, 로그아웃 시 즉시 삭제.
- 비교는 상수 시간 비교(`safeEqual`)로 합니다.
- R2 키는 항상 세션의 `user_id` 로 만들어지고, 조회·삭제 전에 `books` 에서 소유권을 확인합니다 (`ID_RE` 로 id 문자도 제한).

## 파일

```
workers/
  wrangler.toml      D1(DB) + R2(BOOKS_BUCKET) 바인딩
  schema.sql         users / sessions / books / highlights + 인덱스
  src/index.js       Worker 본체 (라우팅, 인증, 동기화, R2 PDF)
  package.json       ESM 표시용 (테스트에서 node 가 그대로 import)
  README.md          이 문서
```
