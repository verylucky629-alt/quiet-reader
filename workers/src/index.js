// 조용한 책장 · Cloudflare Worker 동기화 서버
// D1 바인딩(DB)과 SYNC_TOKEN 비밀 하나만 있으면 동작한다.
//   GET  /health  → { ok, service, auth? }
//   GET  /sync    → { ok, serverTime, books, highlights }
//   POST /sync    → 본문 { books, highlights } 를 updated_at 기준 last-write-wins 로 합치고 전체를 돌려줌
// CORS 는 GitHub Pages 어디에서든 부를 수 있게 열어 두었고, 토큰(Bearer)으로 보호한다.

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-max-age': '86400',
};

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_BOOKS = 400;
const MAX_HIGHLIGHTS = 4000;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...CORS,
    },
  });
}

function str(v, max) {
  return typeof v === 'string' ? v.slice(0, max) : '';
}
function int(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function cleanBook(b) {
  if (!b || typeof b !== 'object' || !b.id) return null;
  return {
    id: str(b.id, 80),
    title: str(b.title, 300),
    author: str(b.author, 200),
    page_count: Math.max(0, int(b.pageCount, 0)),
    last_page: Math.max(1, int(b.lastPage, 1)),
    created_at: int(b.createdAt, 0),
    updated_at: int(b.updatedAt, 0),
    deleted: b.deleted ? 1 : 0,
  };
}

function cleanHighlight(h) {
  if (!h || typeof h !== 'object' || !h.id || !h.bookId) return null;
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
    id: str(h.id, 80),
    book_id: str(h.bookId, 80),
    page: Math.max(1, int(h.page, 1)),
    text: str(h.text, 6000),
    note: str(h.note, 6000),
    color: ['grey1', 'grey2', 'slate'].includes(h.color) ? h.color : 'grey1',
    rects: JSON.stringify(safeRects),
    created_at: int(h.createdAt, 0),
    updated_at: int(h.updatedAt, 0),
    deleted: h.deleted ? 1 : 0,
  };
}

function rowToBook(r) {
  return {
    id: r.id, title: r.title, author: r.author, pageCount: r.page_count,
    lastPage: r.last_page, createdAt: r.created_at, updatedAt: r.updated_at, deleted: r.deleted ? 1 : 0,
  };
}
function rowToHighlight(r) {
  let rects = [];
  try { rects = JSON.parse(r.rects || '[]'); } catch (_) { rects = []; }
  return {
    id: r.id, bookId: r.book_id, page: r.page, text: r.text, note: r.note, color: r.color,
    rects, createdAt: r.created_at, updatedAt: r.updated_at, deleted: r.deleted ? 1 : 0,
  };
}

async function listAll(env) {
  const [books, highlights] = await Promise.all([
    env.DB.prepare('SELECT * FROM books ORDER BY updated_at').all(),
    env.DB.prepare('SELECT * FROM highlights ORDER BY updated_at').all(),
  ]);
  return json({
    ok: true,
    serverTime: Date.now(),
    books: (books.results || []).map(rowToBook),
    highlights: (highlights.results || []).map(rowToHighlight),
  });
}

async function handleSync(request, env) {
  const length = parseInt(request.headers.get('content-length') || '0', 10);
  if (length && length > MAX_BODY_BYTES) return json({ ok: false, error: 'payload_too_large' }, 413);

  let body;
  try { body = await request.json(); } catch (_) { return json({ ok: false, error: 'invalid_json' }, 400); }
  if (!body || typeof body !== 'object') return json({ ok: false, error: 'invalid_body' }, 400);

  const books = (Array.isArray(body.books) ? body.books : []).slice(0, MAX_BOOKS).map(cleanBook).filter(Boolean);
  const highlights = (Array.isArray(body.highlights) ? body.highlights : []).slice(0, MAX_HIGHLIGHTS).map(cleanHighlight).filter(Boolean);

  const statements = [];
  for (const b of books) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO books (id, title, author, page_count, last_page, created_at, updated_at, deleted)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title, author = excluded.author, page_count = excluded.page_count,
           last_page = excluded.last_page, created_at = excluded.created_at,
           updated_at = excluded.updated_at, deleted = excluded.deleted
         WHERE excluded.updated_at > books.updated_at`
      ).bind(b.id, b.title, b.author, b.page_count, b.last_page, b.created_at, b.updated_at, b.deleted)
    );
  }
  for (const h of highlights) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO highlights (id, book_id, page, text, note, color, rects, created_at, updated_at, deleted)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(id) DO UPDATE SET
           book_id = excluded.book_id, page = excluded.page, text = excluded.text,
           note = excluded.note, color = excluded.color, rects = excluded.rects,
           created_at = excluded.created_at, updated_at = excluded.updated_at, deleted = excluded.deleted
         WHERE excluded.updated_at > highlights.updated_at`
      ).bind(h.id, h.book_id, h.page, h.text, h.note, h.color, h.rects, h.created_at, h.updated_at, h.deleted)
    );
  }

  // D1 batch는 한 번에 수백 개까지 받으므로 100개씩 나눠 실행
  for (let i = 0; i < statements.length; i += 100) {
    await env.DB.batch(statements.slice(i, i + 100));
  }
  return listAll(env);
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(request.url);

    if (url.pathname === '/health' && request.method === 'GET') {
      const auth = request.headers.get('authorization');
      if (auth) {
        if (!env.SYNC_TOKEN || auth !== `Bearer ${env.SYNC_TOKEN}`) {
          return json({ ok: false, error: 'unauthorized' }, 401);
        }
        return json({ ok: true, service: 'quiet-reader-sync', auth: true, time: Date.now() });
      }
      return json({ ok: true, service: 'quiet-reader-sync', time: Date.now() });
    }

    if (!env.SYNC_TOKEN) return json({ ok: false, error: 'SYNC_TOKEN secret is not set' }, 500);
    const auth = (request.headers.get('authorization') || '').trim();
    if (auth !== `Bearer ${env.SYNC_TOKEN}`) return json({ ok: false, error: 'unauthorized' }, 401);
    if (!env.DB) return json({ ok: false, error: 'D1 binding DB is missing' }, 500);

    if (url.pathname === '/sync' && request.method === 'POST') return handleSync(request, env);
    if (url.pathname === '/sync' && request.method === 'GET') return listAll(env);

    return json({ ok: false, error: 'not_found' }, 404);
  },
};
