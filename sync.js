// 조용한 책장 · Cloudflare 동기화 어댑터
// Worker + D1 REST 프로토콜
//   GET  {api}/health  → { ok, service }
//   POST {api}/sync    → { ok, serverTime, books, highlights }  (last-write-wins by updatedAt)
// 설정을 비워 두면 이 모듈은 아무 일도 하지 않고, 앱은 IndexedDB만으로 완전히 동작한다.

import * as db from './db.js';

const CONFIG_KEY = 'qr-sync-v1';
const LAST_SYNC_KEY = 'qr-last-sync-v1';

export function loadSyncConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    const cfg = raw ? JSON.parse(raw) : null;
    return {
      apiUrl: (cfg && typeof cfg.apiUrl === 'string') ? cfg.apiUrl : '',
      token: (cfg && typeof cfg.token === 'string') ? cfg.token : '',
    };
  } catch (_) {
    return { apiUrl: '', token: '' };
  }
}

export function saveSyncConfig(cfg) {
  const clean = {
    apiUrl: normalizeBase(cfg.apiUrl || ''),
    token: (cfg.token || '').trim(),
  };
  try { localStorage.setItem(CONFIG_KEY, JSON.stringify(clean)); } catch (_) { /* noop */ }
  return clean;
}

export function isConfigured(cfg) {
  return !!(cfg && cfg.apiUrl && cfg.token);
}

export function normalizeBase(url) {
  let u = String(url || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  u = u.replace(/\/+$/, '');
  u = u.replace(/\/sync$/i, '');
  return u;
}

export function getLastSync() {
  try {
    const raw = localStorage.getItem(LAST_SYNC_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function setLastSync(info) {
  try { localStorage.setItem(LAST_SYNC_KEY, JSON.stringify(info)); } catch (_) { /* noop */ }
}

async function parseResponse(res) {
  let data = null;
  try { data = await res.json(); } catch (_) { /* not json */ }
  return data;
}

function friendlyHttpError(status, data) {
  if (status === 401 || status === 403) return new Error('토큰이 맞지 않아요 (' + status + '). Worker에 넣은 SYNC_TOKEN과 같은지 확인해 주세요.');
  if (status === 404) return new Error('주소를 찾지 못했어요 (404). workers.dev 주소가 맞는지 확인해 주세요.');
  if (status === 500 && data && data.error === 'SYNC_TOKEN secret is not set') return new Error('Worker에 SYNC_TOKEN 비밀이 아직 없어요. `wrangler secret put SYNC_TOKEN`을 먼저 실행해 주세요.');
  const extra = data && data.error ? ' (' + String(data.error).slice(0, 120) + ')' : '';
  return new Error('동기화 서버 오류 ' + status + extra);
}

function networkError() {
  return new Error('서버에 연결하지 못했어요. 주소와 네트워크를 확인해 주세요.');
}

// ── 연결 확인 ─────────────────────────────
export async function testConnection(cfg) {
  const base = normalizeBase(cfg.apiUrl);
  if (!base) throw new Error('동기화 API 주소를 먼저 넣어 주세요.');
  const token = (cfg.token || '').trim();
  if (!token) throw new Error('토큰을 먼저 넣어 주세요.');
  let res;
  try {
    res = await fetch(base + '/health', {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + token },
      cache: 'no-store',
    });
  } catch (_) {
    throw networkError();
  }
  const data = await parseResponse(res);
  if (!res.ok) throw friendlyHttpError(res.status, data);
  if (!data || data.ok !== true || data.service !== 'quiet-reader-sync') {
    throw new Error('이 주소는 조용한 책장 동기화 Worker가 아니에요.');
  }
  return data;
}

// ── 양방향 동기화 ─────────────────────────
function bookForWire(b) {
  return {
    id: b.id,
    title: b.title || '',
    author: b.author || '',
    pageCount: b.pageCount || 0,
    lastPage: b.lastPage || 1,
    createdAt: b.createdAt || 0,
    updatedAt: b.updatedAt || 0,
    deleted: b.deleted ? 1 : 0,
  };
}

function hlForWire(h) {
  return {
    id: h.id,
    bookId: h.bookId,
    page: h.page || 1,
    text: h.text || '',
    note: h.note || '',
    color: h.color || 'grey1',
    rects: Array.isArray(h.rects) ? h.rects : [],
    createdAt: h.createdAt || 0,
    updatedAt: h.updatedAt || 0,
    deleted: h.deleted ? 1 : 0,
  };
}

export async function runSync(cfg) {
  const base = normalizeBase(cfg.apiUrl);
  const token = (cfg.token || '').trim();
  if (!base) throw new Error('동기화 API 주소를 먼저 넣어 주세요.');
  if (!token) throw new Error('토큰을 먼저 넣어 주세요.');

  const [localBooks, localHighlights] = await Promise.all([
    db.getAllBooks(),
    db.getAllHighlights(true),
  ]);

  let res;
  try {
    res = await fetch(base + '/sync', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      cache: 'no-store',
      body: JSON.stringify({
        clientTime: Date.now(),
        books: localBooks.map(bookForWire),
        highlights: localHighlights.map(hlForWire),
      }),
    });
  } catch (_) {
    throw networkError();
  }
  const data = await parseResponse(res);
  if (!res.ok) throw friendlyHttpError(res.status, data);
  if (!data || data.ok !== true) {
    throw new Error(data && data.error ? '동기화 실패: ' + String(data.error) : '동기화에 실패했어요.');
  }

  // 서버가 합쳐서 돌려준 결과를 로컬에 반영 (서버가 더 최신인 것만 덮어씀)
  const localBookMap = new Map(localBooks.map((b) => [b.id, b]));
  const booksToPut = [];
  for (const rb of data.books || []) {
    if (!rb || !rb.id) continue;
    const local = localBookMap.get(rb.id);
    if (local && (rb.updatedAt || 0) <= (local.updatedAt || 0)) continue;
    if (local) {
      booksToPut.push({
        ...local,
        title: rb.title ?? local.title,
        author: rb.author ?? local.author,
        pageCount: rb.pageCount ?? local.pageCount,
        lastPage: rb.lastPage ?? local.lastPage,
        createdAt: rb.createdAt ?? local.createdAt,
        updatedAt: rb.updatedAt ?? local.updatedAt,
        deleted: rb.deleted ? 1 : 0,
        // 파일·표지는 기기에만 있는 정보라 보존
        hasFile: local.hasFile,
        cover: local.cover ?? null,
        filename: local.filename,
        size: local.size,
      });
    } else {
      booksToPut.push({
        id: rb.id,
        title: rb.title || '제목 없는 책',
        author: rb.author || '',
        pageCount: rb.pageCount || 0,
        lastPage: rb.lastPage || 1,
        createdAt: rb.createdAt || 0,
        updatedAt: rb.updatedAt || 0,
        deleted: rb.deleted ? 1 : 0,
        hasFile: false,
        cover: null,
        filename: '',
        size: 0,
      });
    }
  }
  await db.putBooks(booksToPut);

  const localHlMap = new Map(localHighlights.map((h) => [h.id, h]));
  const hlsToPut = [];
  for (const rh of data.highlights || []) {
    if (!rh || !rh.id) continue;
    const local = localHlMap.get(rh.id);
    if (local && (rh.updatedAt || 0) <= (local.updatedAt || 0)) continue;
    hlsToPut.push({
      id: rh.id,
      bookId: rh.bookId,
      page: rh.page || 1,
      text: rh.text || '',
      note: rh.note || '',
      color: rh.color || 'grey1',
      rects: Array.isArray(rh.rects) ? rh.rects : [],
      createdAt: rh.createdAt || 0,
      updatedAt: rh.updatedAt || 0,
      deleted: rh.deleted ? 1 : 0,
    });
  }
  await db.putHighlights(hlsToPut);

  const info = {
    at: Date.now(),
    serverTime: data.serverTime || null,
    books: (data.books || []).filter((b) => !b.deleted).length,
    highlights: (data.highlights || []).filter((h) => !h.deleted).length,
    pulled: booksToPut.length + hlsToPut.length,
  };
  setLastSync(info);
  return info;
}
