// 조용한 책장 · Cloudflare Worker (계정 로그인 + D1 동기화 + R2 PDF 원본)
//
// 바인딩: env.DB (D1), env.BOOKS_BUCKET (R2)
//
//   GET    /health              → { ok, service, accounts, r2, time }
//   POST   /auth/signup         → { email, password }  → 계정 생성 + 세션 토큰 발급
//   POST   /auth/login          → { email, password }  → 세션 토큰 발급
//   POST   /auth/logout         → Bearer 토큰의 세션 삭제
//   GET    /auth/me             → 현재 로그인 계정
//   POST   /sync                → Bearer 인증 필수. 내 책·하이라이트를 updatedAt 기준
//                                 last-write-wins 로 합치고 내 전체 목록을 돌려줌
//   PUT    /books/:id/pdf       → 내 책의 PDF 원본을 R2 {user_id}/{book_id}.pdf 에 저장
//   GET    /books/:id/pdf       → 내 책의 PDF 원본을 R2에서 스트리밍 (본인만)
//   DELETE /books/:id/pdf       → 내 책의 PDF 원본을 R2에서 삭제
//
// 보안 요약
//   - 비밀번호: Web Crypto PBKDF2-SHA256, 100,000회, 계정마다 랜덤 16바이트 솔트. DB에는 해시만.
//   - 세션 토큰: 랜덤 32바이트(base64url). DB에는 SHA-256 해시만. 유효기간 60일.
//   - 모든 /sync·/books 요청은 세션의 user_id 로만 조회·수정한다. 남의 책 id 로는 R2도 D1도 못 건드린다.
//   - CORS 는 GitHub Pages 어디에서든 부를 수 있게 열어 두었고, 권한은 Bearer 세션 토큰으로만 판단한다.

const SERVICE = 'quiet-reader-sync';
const API_VERSION = 2;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'access-control-allow-max-age': '86400',
  'access-control-expose-headers': 'content-length, content-disposition, etag',
};

const PBKDF2_ITERATIONS = 100000; // Workers Web Crypto PBKDF2 상한
const SESSION_TTL_MS = 60 * 24 * 60 * 60 * 1000; // 60일
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 200;
const EMAIL_MAX = 254;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const MAX_SYNC_BYTES = 12 * 1024 * 1024;
const MAX_BOOKS = 500;
const MAX_HIGHLIGHTS = 8000;
const MAX_COVER_CHARS = 60000; // 표지 썸네일(JPEG data URL) 상한
const MAX_PDF_BYTES = 50 * 1024 * 1024; // R2에 올리는 PDF 한 권 상한 (무료 플랜 메모리 보호)

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const COLORS = ['grey1', 'grey2', 'slate'];

// ── 응답 도우미 ─────────────────────────────
function json(body, status = 200, extra = null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...CORS,
      ...(extra || {}),
    },
  });
}
function fail(status, error, extra = null) {
  return json({ ok: false, error, ...(extra || {}) }, status);
}

const enc = new TextEncoder();

function str(v, max) {
  return typeof v === 'string' ? v.slice(0, max) : '';
}
function int(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}
function bytesToB64(bytes) {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}
function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64Url(bytes) {
  return bytesToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function bytesToHex(buf) {
  const u8 = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < u8.length; i++) out += u8[i].toString(16).padStart(2, '0');
  return out;
}
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return bytesToHex(digest);
}
async function pbkdf2(password, saltBytes) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    key,
    256
  );
  return bytesToB64(new Uint8Array(bits));
}
// 길이가 달라도 시간 차이가 거의 나지 않게 비교
function safeEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  let diff = sa.length ^ sb.length;
  const n = Math.max(sa.length, sb.length);
  for (let i = 0; i < n; i++) {
    diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  }
  return diff === 0;
}

async function readJson(request, maxBytes) {
  const declared = parseInt(request.headers.get('content-length') || '0', 10);
  if (declared && declared > maxBytes) return { error: fail(413, 'payload_too_large') };
  let text;
  try {
    text = await request.text();
  } catch (_) {
    return { error: fail(400, 'invalid_body') };
  }
  if (text.length > maxBytes) return { error: fail(413, 'payload_too_large') };
  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    return { error: fail(400, 'invalid_json') };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: fail(400, 'invalid_body') };
  return { data };
}

// ── 계정·세션 ───────────────────────────────
function normalizeEmail(v) {
  return String(v || '').trim().toLowerCase();
}

function validEmail(email) {
  return email.length >= 5 && email.length <= EMAIL_MAX && EMAIL_RE.test(email);
}

async function issueSession(env, userId) {
  const token = bytesToB64Url(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  await env.DB.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)')
    .bind(tokenHash, userId, now, expiresAt)
    .run();
  return { token, expiresAt };
}

async function authenticate(request, env) {
  const hdr = (request.headers.get('authorization') || '').trim();
  const m = /^Bearer\s+(.+)$/i.exec(hdr);
  if (!m) return null;
  const token = m[1].trim();
  if (token.length < 20 || token.length > 200) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT s.token_hash, s.user_id, s.expires_at, u.email, u.created_at AS user_created_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?1`
  ).bind(tokenHash).first();
  if (!row) return null;
  if (int(row.expires_at, 0) <= Date.now()) {
    try { await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?1').bind(tokenHash).run(); } catch (_) { /* noop */ }
    return null;
  }
  return {
    userId: row.user_id,
    email: row.email,
    createdAt: int(row.user_created_at, 0),
    expiresAt: int(row.expires_at, 0),
    tokenHash,
  };
}

async function handleSignup(request, env) {
  if (!env.DB) return fail(500, 'd1_binding_missing');
  const { data: body, error } = await readJson(request, 8 * 1024);
  if (error) return error;

  const email = normalizeEmail(body.email);
  const password = typeof body.password === 'string' ? body.password : '';
  if (!validEmail(email)) return fail(400, 'invalid_email');
  if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) return fail(400, 'weak_password');

  const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?1').bind(email).first();
  if (existing) return fail(409, 'email_taken');

  const userId = crypto.randomUUID();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const saltB64 = bytesToB64(salt);
  const hash = await pbkdf2(password, salt);
  const now = Date.now();

  try {
    await env.DB.prepare(
      'INSERT INTO users (id, email, password_hash, password_salt, created_at) VALUES (?1, ?2, ?3, ?4, ?5)'
    ).bind(userId, email, hash, saltB64, now).run();
  } catch (_) {
    // 동시에 같은 이메일로 가입한 경우 UNIQUE 제약에 걸린다
    return fail(409, 'email_taken');
  }

  const session = await issueSession(env, userId);
  return json({
    ok: true,
    user: { id: userId, email, createdAt: now },
    token: session.token,
    expiresAt: session.expiresAt,
  }, 201);
}

async function handleLogin(request, env) {
  if (!env.DB) return fail(500, 'd1_binding_missing');
  const { data: body, error } = await readJson(request, 8 * 1024);
  if (error) return error;

  const email = normalizeEmail(body.email);
  const password = typeof body.password === 'string' ? body.password : '';
  if (!validEmail(email) || !password || password.length > PASSWORD_MAX) {
    return fail(401, 'invalid_credentials');
  }

  const user = await env.DB.prepare(
    'SELECT id, email, password_hash, password_salt, created_at FROM users WHERE email = ?1'
  ).bind(email).first();
  if (!user) {
    // 없는 계정이어도 비슷한 시간이 걸리게 한 번 해시해 둔다
    await pbkdf2(password, new Uint8Array(16));
    return fail(401, 'invalid_credentials');
  }
  const hash = await pbkdf2(password, b64ToBytes(user.password_salt));
  if (!safeEqual(hash, user.password_hash)) return fail(401, 'invalid_credentials');

  // 만료된 세션 정리 (가끔)
  try {
    await env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?1').bind(Date.now()).run();
  } catch (_) { /* noop */ }

  const session = await issueSession(env, user.id);
  return json({
    ok: true,
    user: { id: user.id, email: user.email, createdAt: int(user.created_at, 0) },
    token: session.token,
    expiresAt: session.expiresAt,
  });
}

async function handleLogout(request, env, auth) {
  if (!auth) return fail(401, 'unauthorized');
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?1').bind(auth.tokenHash).run();
  return json({ ok: true });
}

function handleMe(auth) {
  if (!auth) return fail(401, 'unauthorized');
  return json({
    ok: true,
    user: { id: auth.userId, email: auth.email, createdAt: auth.createdAt },
    expiresAt: auth.expiresAt,
  });
}

// ── 책·하이라이트 정리 ──────────────────────
function cleanBook(b) {
  if (!b || typeof b !== 'object' || typeof b.id !== 'string' || !ID_RE.test(b.id)) return null;
  let cover = typeof b.cover === 'string' ? b.cover : '';
  if (cover && !/^data:image\/(jpeg|png|webp);base64,/i.test(cover)) cover = '';
  if (cover.length > MAX_COVER_CHARS) cover = '';
  return {
    id: b.id,
    title: str(b.title, 300),
    author: str(b.author, 200),
    cover,
    page_count: Math.max(0, int(b.pageCount, 0)),
    last_page: Math.max(1, int(b.lastPage, 1)),
    created_at: int(b.createdAt, 0),
    updated_at: int(b.updatedAt, 0),
    deleted: b.deleted ? 1 : 0,
  };
}

function cleanHighlight(h) {
  if (!h || typeof h !== 'object') return null;
  if (typeof h.id !== 'string' || !ID_RE.test(h.id)) return null;
  if (typeof h.bookId !== 'string' || !ID_RE.test(h.bookId)) return null;
  let rects = h.rects;
  if (typeof rects === 'string') {
    try { rects = JSON.parse(rects); } catch (_) { rects = []; }
  }
  if (!Array.isArray(rects)) rects = [];
  // 좌표는 페이지 대비 비율(0..1) 4개 숫자만 남긴다
  const safeRects = rects.slice(0, 200).map((r) => ({
    x: Number(r && r.x) || 0,
    y: Number(r && r.y) || 0,
    w: Number(r && r.w) || 0,
    h: Number(r && r.h) || 0,
  }));
  return {
    id: h.id,
    book_id: h.bookId,
    page: Math.max(1, int(h.page, 1)),
    color: COLORS.includes(h.color) ? h.color : 'grey1',
    text: str(h.text, 6000),
    note: str(h.note, 6000),
    rects_json: JSON.stringify(safeRects),
    created_at: int(h.createdAt, 0),
    updated_at: int(h.updatedAt, 0),
    deleted: h.deleted ? 1 : 0,
  };
}

function rowToBook(r) {
  return {
    id: r.id,
    title: r.title || '',
    author: r.author || '',
    cover: r.cover || '',
    pageCount: int(r.page_count, 0),
    lastPage: int(r.last_page, 1) || 1,
    r2Key: r.r2_key || '',
    fileSize: int(r.file_size, 0),
    createdAt: int(r.created_at, 0),
    updatedAt: int(r.updated_at, 0),
    deleted: r.deleted ? 1 : 0,
  };
}

function rowToHighlight(r) {
  let rects = [];
  try { rects = JSON.parse(r.rects_json || '[]'); } catch (_) { rects = []; }
  if (!Array.isArray(rects)) rects = [];
  return {
    id: r.id,
    bookId: r.book_id,
    page: int(r.page, 1) || 1,
    color: r.color || 'grey1',
    text: r.text || '',
    note: r.note || '',
    rects,
    createdAt: int(r.created_at, 0),
    updatedAt: int(r.updated_at, 0),
    deleted: r.deleted ? 1 : 0,
  };
}

async function listAll(env, userId) {
  const [books, highlights] = await Promise.all([
    env.DB.prepare(
      `SELECT id, title, author, cover, page_count, last_page, r2_key, file_size, created_at, updated_at, deleted
         FROM books WHERE user_id = ?1 ORDER BY updated_at`
    ).bind(userId).all(),
    env.DB.prepare(
      `SELECT id, book_id, page, color, text, note, rects_json, created_at, updated_at, deleted
         FROM highlights WHERE user_id = ?1 ORDER BY updated_at`
    ).bind(userId).all(),
  ]);
  return json({
    ok: true,
    serverTime: Date.now(),
    books: (books.results || []).map(rowToBook),
    highlights: (highlights.results || []).map(rowToHighlight),
  });
}

async function handleSync(request, env, auth) {
  if (!auth) return fail(401, 'unauthorized');
  const { data: body, error } = await readJson(request, MAX_SYNC_BYTES);
  if (error) return error;

  const userId = auth.userId;
  const rawBooks = Array.isArray(body.books) ? body.books.slice(0, MAX_BOOKS) : [];
  const rawHighlights = Array.isArray(body.highlights) ? body.highlights.slice(0, MAX_HIGHLIGHTS) : [];
  const books = rawBooks.map(cleanBook).filter(Boolean);
  const highlights = rawHighlights.map(cleanHighlight).filter(Boolean);

  const statements = [];
  for (const b of books) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO books (id, user_id, title, author, cover, page_count, last_page, r2_key, file_size, created_at, updated_at, deleted)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, 0, ?8, ?9, ?10)
         ON CONFLICT(user_id, id) DO UPDATE SET
           title = excluded.title, author = excluded.author, cover = excluded.cover,
           page_count = excluded.page_count, last_page = excluded.last_page,
           created_at = excluded.created_at, updated_at = excluded.updated_at, deleted = excluded.deleted
         WHERE excluded.updated_at > books.updated_at`
      ).bind(b.id, userId, b.title, b.author, b.cover, b.page_count, b.last_page, b.created_at, b.updated_at, b.deleted)
    );
  }
  for (const h of highlights) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO highlights (id, user_id, book_id, page, color, text, note, rects_json, created_at, updated_at, deleted)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(user_id, id) DO UPDATE SET
           book_id = excluded.book_id, page = excluded.page, color = excluded.color,
           text = excluded.text, note = excluded.note, rects_json = excluded.rects_json,
           created_at = excluded.created_at, updated_at = excluded.updated_at, deleted = excluded.deleted
         WHERE excluded.updated_at > highlights.updated_at`
      ).bind(h.id, userId, h.book_id, h.page, h.color, h.text, h.note, h.rects_json, h.created_at, h.updated_at, h.deleted)
    );
  }

  // D1 batch는 한 번에 수백 개까지 받으므로 100개씩 나눠 실행
  for (let i = 0; i < statements.length; i += 100) {
    await env.DB.batch(statements.slice(i, i + 100));
  }
  return listAll(env, userId);
}

// ── PDF 원본 (R2) ───────────────────────────
function pdfKey(userId, bookId) {
  return `${userId}/${bookId}.pdf`;
}

async function handlePdf(request, env, auth, bookId, method) {
  if (!auth) return fail(401, 'unauthorized');
  if (!ID_RE.test(bookId)) return fail(400, 'invalid_book_id');
  if (!env.BOOKS_BUCKET) return fail(500, 'r2_binding_missing');

  const userId = auth.userId;
  const book = await env.DB.prepare(
    'SELECT id, title, deleted, r2_key, file_size FROM books WHERE user_id = ?1 AND id = ?2'
  ).bind(userId, bookId).first();
  if (!book) return fail(404, 'book_not_found');

  if (method === 'PUT') {
    if (book.deleted) return fail(409, 'book_deleted');
    const type = (request.headers.get('content-type') || '').toLowerCase();
    if (!type.startsWith('application/pdf')) return fail(415, 'unsupported_media_type');
    const declared = parseInt(request.headers.get('content-length') || '0', 10);
    if (declared && declared > MAX_PDF_BYTES) return fail(413, 'pdf_too_large');

    let buf;
    try {
      buf = await request.arrayBuffer();
    } catch (_) {
      return fail(400, 'invalid_body');
    }
    if (!buf || buf.byteLength === 0) return fail(400, 'empty_pdf');
    if (buf.byteLength > MAX_PDF_BYTES) return fail(413, 'pdf_too_large');
    const head = new Uint8Array(buf.slice(0, 5));
    if (!(head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46 && head[4] === 0x2d)) {
      return fail(415, 'not_a_pdf'); // "%PDF-"
    }
    const sha256 = bytesToHex(await crypto.subtle.digest('SHA-256', buf));
    const key = pdfKey(userId, bookId);
    await env.BOOKS_BUCKET.put(key, buf, {
      httpMetadata: { contentType: 'application/pdf' },
      customMetadata: { userId, bookId, sha256 },
    });
    // updated_at 은 건드리지 않는다: 읽은 쪽·하이라이트의 last-write-wins 와 섞이지 않게
    await env.DB.prepare('UPDATE books SET r2_key = ?1, file_size = ?2 WHERE user_id = ?3 AND id = ?4')
      .bind(key, buf.byteLength, userId, bookId)
      .run();
    return json({ ok: true, bookId, r2Key: key, fileSize: buf.byteLength, sha256 });
  }

  if (method === 'GET' || method === 'HEAD') {
    if (!book.r2_key) return fail(404, 'pdf_not_found');
    const obj = await env.BOOKS_BUCKET.get(book.r2_key);
    if (!obj) return fail(404, 'pdf_not_found');
    const size = int(obj.size, int(book.file_size, 0));
    const headers = {
      'content-type': (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/pdf',
      'content-length': String(size || 0),
      'cache-control': 'private, max-age=0, must-revalidate',
      'content-disposition': `inline; filename="${bookId}.pdf"`,
      'accept-ranges': 'none',
      ...CORS,
    };
    if (obj.httpMetadata && obj.httpMetadata.contentType) headers['content-type'] = obj.httpMetadata.contentType;
    if (obj.etag) headers.etag = `"${obj.etag}"`;
    if (method === 'HEAD') return new Response(null, { status: 200, headers });
    return new Response(obj.body, { status: 200, headers });
  }

  if (method === 'DELETE') {
    let removed = false;
    if (book.r2_key) {
      await env.BOOKS_BUCKET.delete(book.r2_key);
      removed = true;
    }
    await env.DB.prepare('UPDATE books SET r2_key = NULL, file_size = 0 WHERE user_id = ?1 AND id = ?2')
      .bind(userId, bookId)
      .run();
    return json({ ok: true, bookId, removed });
  }

  return fail(405, 'method_not_allowed');
}

// ── 라우터 ──────────────────────────────────
async function route(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;

  if (path === '/health' && method === 'GET') {
    return json({
      ok: true,
      service: SERVICE,
      version: API_VERSION,
      accounts: true,
      r2: !!env.BOOKS_BUCKET,
      d1: !!env.DB,
      time: Date.now(),
    });
  }

  if (!env.DB) return fail(500, 'd1_binding_missing');

  if (path === '/auth/signup' && method === 'POST') return handleSignup(request, env);
  if (path === '/auth/login' && method === 'POST') return handleLogin(request, env);

  const needsAuth = path === '/auth/logout' || path === '/auth/me' || path === '/sync' || path.startsWith('/books/');
  const auth = needsAuth ? await authenticate(request, env) : null;

  if (path === '/auth/logout' && method === 'POST') return handleLogout(request, env, auth);
  if (path === '/auth/me' && method === 'GET') return handleMe(auth);

  if (path === '/sync') {
    if (method === 'POST') return handleSync(request, env, auth);
    if (method === 'GET') {
      if (!auth) return fail(401, 'unauthorized');
      return listAll(env, auth.userId);
    }
    return fail(405, 'method_not_allowed');
  }

  const pdfMatch = /^\/books\/([^/]+)\/pdf$/.exec(path);
  if (pdfMatch) {
    let bookId;
    try { bookId = decodeURIComponent(pdfMatch[1]); } catch (_) { return fail(400, 'invalid_book_id'); }
    return handlePdf(request, env, auth, bookId, method);
  }

  return fail(404, 'not_found');
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      console.error('quiet-reader-sync error', err && err.stack ? err.stack : err);
      return json({ ok: false, error: 'internal_error' }, 500);
    }
  },
};
