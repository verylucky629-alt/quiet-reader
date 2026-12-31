-- 조용한 책장 · D1 스키마 (계정 + 세션 + 책 메타 + 하이라이트)
-- 저장소 루트에서: wrangler d1 execute quiet-reader-db --remote --file=./workers/schema.sql
-- (예전 SYNC_TOKEN 버전 스키마가 이미 들어간 D1이라면 테이블을 한 번 비운 뒤 실행해 주세요. workers/README.md 참고)

-- 계정: 이메일은 소문자로 정규화해 저장, 비밀번호는 PBKDF2-SHA256 해시와 솔트만 저장
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT 0
);

-- 세션: 랜덤 토큰의 SHA-256 해시만 저장 (원문 토큰은 서버에 남지 않음)
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- 책 메타: 계정별로 분리 (PRIMARY KEY (user_id, id))
-- r2_key / file_size 는 PDF 원본을 R2에 올릴 때 서버가 채운다 (PDF 키: {user_id}/{book_id}.pdf)
CREATE TABLE IF NOT EXISTS books (
  id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '',
  cover TEXT NOT NULL DEFAULT '',
  page_count INTEGER NOT NULL DEFAULT 0,
  last_page INTEGER NOT NULL DEFAULT 1,
  r2_key TEXT,
  file_size INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS idx_books_user_updated ON books(user_id, updated_at);

-- 회색 하이라이트와 메모: 계정별로 분리 (PRIMARY KEY (user_id, id))
-- rects_json 은 페이지 대비 비율 좌표 [{ x, y, w, h }] 배열의 JSON 문자열
CREATE TABLE IF NOT EXISTS highlights (
  id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  page INTEGER NOT NULL DEFAULT 1,
  color TEXT NOT NULL DEFAULT 'grey1',
  text TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  rects_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS idx_highlights_user_updated ON highlights(user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_highlights_book ON highlights(user_id, book_id);
