# Cloudflare 동기화 서버 (Worker + D1)

앱은 이 서버 없이도 100% 혼자 동작합니다(IndexedDB). 이 Worker를 배포하면 하이라이트와 읽은 위치를 기기끼리 주고받을 수 있어요. PDF 파일 원본은 올라가지 않습니다.

## 한 번만 배포하면 되는 순서

Node.js가 있는 터미널에서:

```bash
npm install -g wrangler
wrangler login

# 1. D1 데이터베이스 만들고 database_id 복사
wrangler d1 create quiet-reader-db

# 2. workers/wrangler.toml 의 database_id 에 위에서 나온 값을 붙여넣기

# 3. 테이블 만들기 (저장소 루트에서)
wrangler d1 execute quiet-reader-db --remote --file=./workers/schema.sql

# 4. 아무도 모르는 긴 문자열을 비밀 토큰으로 저장 (입력 프롬프트가 뜸)
wrangler secret put SYNC_TOKEN

# 5. Worker 배포
cd workers
wrangler deploy
```

배포가 끝나면 `https://quiet-reader-sync.<내 계정>.workers.dev` 주소가 나옵니다.

## 앱에서 연결

1. 조용한 책장 상단의 **동기화** 버튼을 누릅니다.
2. **동기화 API 주소**에 위 주소를, **토큰**에 4번에서 넣은 문자열을 붙여넣고 저장합니다.
3. **연결 확인**으로 토큰이 맞는지 보고, **지금 동기화**를 누르면 양쪽을 합칩니다.

## API

- `GET /health` → `{ ok: true, service: "quiet-reader-sync" }`
- `GET /sync` (Bearer 토큰) → 전체 책·하이라이트 목록
- `POST /sync` (Bearer 토큰) → 본문 `{ books: [...], highlights: [...] }` 를 `updatedAt` 기준 last-write-wins로 합치고 전체를 돌려줍니다.

삭제는 `deleted: 1` 표시로 전파됩니다. 토큰 하나로 자기 데이터만 다루는 개인용 서버라 다른 사람과 공유하지 마세요.
