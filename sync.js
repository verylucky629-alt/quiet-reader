// 조용한 책장 · 클라우드(계정 로그인 + D1 동기화 + R2 PDF 원본) 어댑터
//
// Worker REST 프로토콜 (workers/README.md 참고)
//   GET    {api}/health                → { ok, service, accounts, r2 }
//   POST   {api}/auth/signup           → { email, password } → { ok, user, token, expiresAt }
//   POST   {api}/auth/login            → { email, password } → { ok, user, token, expiresAt }
//   POST   {api}/auth/logout           → Bearer 세션 삭제
//   GET    {api}/auth/me               → 현재 계정
//   POST   {api}/sync                  → Bearer. { books, highlights } (last-write-wins) → 내 전체 목록
//   PUT    {api}/books/:id/pdf         → Bearer. PDF 바이너리 → R2
//   GET    {api}/books/:id/pdf         → Bearer. R2에서 PDF 스트리밍
//   DELETE {api}/books/:id/pdf         → Bearer. R2 PDF 삭제
//
// 로그인하지 않았을 때(토큰 없음) 이 모듈의 동기화 함수들은 아무것도 하지 않고,
// 앱은 기존처럼 IndexedDB만으로 완전히 동작한다.

import * as db from './db.js';

const CONFIG_KEY = 'qr-cloud-v1';
const LAST_SYNC_KEY = 'qr-last-sync-v1';

// ── 설정 ──────────────────────────────────
export function loadCloudConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    const cfg = raw ? JSON.parse(raw) : null;
    const user = cfg && cfg.user && typeof cfg.user.email === 'string'
      ? { id: typeof cfg.user.id === 'string' ? cfg.user.id : '', email: cfg.user.email }
      : null;
    return {
      apiUrl: cfg && typeof cfg.apiUrl === 'string' ? cfg.apiUrl : '',
      token: cfg && typeof cfg.token === 'string' ? cfg.token : '',
      user,
    };
  } catch (_) {
    return { apiUrl: '', token: '', user: null };
  }
}

export function saveCloudConfig(cfg) {
  const clean = {
    apiUrl: normalizeBase(cfg.apiUrl || ''),
    token: (cfg.token || '').trim(),
    user: cfg.user && cfg.user.email ? { id: cfg.user.id || '', email: cfg.user.email } : null,
  };
  if (!clean.token) clean.user = null;
  try { localStorage.setItem(CONFIG_KEY, JSON.stringify(clean)); } catch (_) { /* noop */ }
  return clean;
}

export function isLoggedIn(cfg) {
  return !!(cfg && cfg.apiUrl && cfg.token && cfg.user && cfg.user.email);
}

export function normalizeBase(url) {
  let u = String(url || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  u = u.replace(/\/+$/, '');
  u = u.replace(/\/(sync|auth|health)$/i, '');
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

// ── 오류 문구 ──────────────────────────────
const ERROR_TEXT = {
  invalid_email: '이메일 모양이 올바르지 않아요.',
  weak_password: '비밀번호는 8자 이상으로 정해 주세요.',
  email_taken: '이미 가입된 이메일이에요. 로그인 탭에서 로그인해 주세요.',
  invalid_credentials: '이메일 또는 비밀번호가 맞지 않아요.',
  unauthorized: '로그인이 필요해요. 다시 로그인해 주세요.',
  book_not_found: '서버에 이 책 정보가 없어요. 먼저 지금 동기화를 눌러 주세요.',
  book_deleted: '서재에서 지운 책이에요.',
  pdf_not_found: 'R2에 이 책의 PDF 원본이 아직 없어요.',
  pdf_too_large: 'PDF가 너무 커요. 한 권에 50MB까지 올릴 수 있어요.',
  empty_pdf: '빈 파일은 올릴 수 없어요.',
  not_a_pdf: 'PDF 파일이 아니에요.',
  unsupported_media_type: 'PDF 파일만 올릴 수 있어요.',
  payload_too_large: '보낼 내용이 너무 커요.',
  invalid_book_id: '책 id 모양이 올바르지 않아요.',
  r2_binding_missing: 'Worker에 R2(BOOKS_BUCKET) 바인딩이 없어요. wrangler.toml을 확인해 주세요.',
  d1_binding_missing: 'Worker에 D1(DB) 바인딩이 없어요. wrangler.toml을 확인해 주세요.',
  internal_error: '서버에서 문제가 생겼어요. 잠시 뒤 다시 시도해 주세요.',
};

function httpError(status, data) {
  const code = data && data.error ? String(data.error) : '';
  let msg = ERROR_TEXT[code] || '';
  if (!msg) {
    if (status === 404) msg = '주소를 찾지 못했어요 (404). Worker 주소가 맞는지 확인해 주세요.';
    else if (status === 401 || status === 403) msg = '권한이 없어요 (' + status + '). 다시 로그인해 주세요.';
    else msg = '서버 오류 ' + status + (code ? ' (' + code + ')' : '');
  }
  const err = new Error(msg);
  err.code = code;
  err.status = status;
  return err;
}

function networkError() {
  return new Error('서버에 연결하지 못했어요. Worker 주소와 네트워크를 확인해 주세요.');
}

async function apiRequest(base, path, { method = 'GET', token = '', body = null } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== null) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(base + path, {
      method,
      headers,
      cache: 'no-store',
      body: body !== null ? JSON.stringify(body) : undefined,
    });
  } catch (_) {
    throw networkError();
  }
  let data = null;
  try { data = await res.json(); } catch (_) { /* not json */ }
  if (!res.ok) throw httpError(res.status, data);
  return data;
}

// ── 연결 확인 ─────────────────────────────
export async function testConnection(apiUrl) {
  const base = normalizeBase(apiUrl);
  if (!base) throw new Error('Worker 서버 주소를 먼저 넣어 주세요.');
  let res;
  try {
    res = await fetch(base + '/health', { method: 'GET', cache: 'no-store' });
  } catch (_) {
    throw networkError();
  }
  let data = null;
  try { data = await res.json(); } catch (_) { /* not json */ }
  if (!res.ok) throw httpError(res.status, data);
  if (!data || data.ok !== true || data.service !== 'quiet-reader-sync') {
    throw new Error('이 주소는 조용한 책장 Worker가 아니에요.');
  }
  if (data.accounts !== true || data.r2 !== true) {
    throw new Error('Worker는 켜져 있는데 R2·계정 기능이 빠져 있어요. workers/wrangler.toml과 최신 배포를 확인해 주세요.');
  }
  return data;
}

// ── 계정 ──────────────────────────────────
function authPayload(data) {
  if (!data || data.ok !== true || !data.token || !data.user) {
    throw new Error('로그인 응답을 알아보지 못했어요.');
  }
  return {
    token: data.token,
    expiresAt: data.expiresAt || 0,
    user: { id: data.user.id || '', email: data.user.email || '' },
  };
}

export async function signup(apiUrl, email, password) {
  const base = normalizeBase(apiUrl);
  if (!base) throw new Error('Worker 서버 주소를 먼저 넣어 주세요.');
  const data = await apiRequest(base, '/auth/signup', { method: 'POST', body: { email, password } });
  return authPayload(data);
}

export async function login(apiUrl, email, password) {
  const base = normalizeBase(apiUrl);
  if (!base) throw new Error('Worker 서버 주소를 먼저 넣어 주세요.');
  const data = await apiRequest(base, '/auth/login', { method: 'POST', body: { email, password } });
  return authPayload(data);
}

export async function fetchMe(apiUrl, token) {
  const base = normalizeBase(apiUrl);
  if (!base) throw new Error('Worker 서버 주소를 먼저 넣어 주세요.');
  if (!token) throw new Error('로그인이 필요해요.');
  const data = await apiRequest(base, '/auth/me', { token });
  if (!data || data.ok !== true || !data.user) throw new Error('계정 정보를 읽지 못했어요.');
  return data;
}

export async function logout(apiUrl, token) {
  const base = normalizeBase(apiUrl);
  if (!base || !token) return;
  try {
    await apiRequest(base, '/auth/logout', { method: 'POST', token });
  } catch (_) {
    // 서버와 연결이 안 돼도 이 기기에서는 로그아웃한다
  }
}

// ── 양방향 동기화 (메타: 책·하이라이트) ────
function bookForWire(b) {
  return {
    id: b.id,
    title: b.title || '',
    author: b.author || '',
    cover: typeof b.cover === 'string' ? b.cover : '',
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
  const base = normalizeBase(cfg && cfg.apiUrl);
  if (!base) throw new Error('Worker 서버 주소를 먼저 넣어 주세요.');
  if (!cfg.token) throw new Error('로그인이 필요해요.');

  const [localBooks, localHighlights] = await Promise.all([
    db.getAllBooks(),
    db.getAllHighlights(true),
  ]);

  const data = await apiRequest(base, '/sync', {
    method: 'POST',
    token: cfg.token,
    body: {
      clientTime: Date.now(),
      books: localBooks.map(bookForWire),
      highlights: localHighlights.map(hlForWire),
    },
  });
  if (!data || data.ok !== true) throw new Error('동기화에 실패했어요.');

  // 서버가 합쳐서 돌려준 결과를 로컬에 반영 (서버가 더 최신인 것만 덮어씀)
  const localBookMap = new Map(localBooks.map((b) => [b.id, b]));
  const booksToPut = [];
  const filesToDelete = [];
  const seenRemote = new Set();
  for (const rb of data.books || []) {
    if (!rb || !rb.id) continue;
    seenRemote.add(rb.id);
    const local = localBookMap.get(rb.id);
    const serverR2 = rb.r2Key || '';
    const serverSize = rb.fileSize || 0;
    if (local && (rb.updatedAt || 0) <= (local.updatedAt || 0)) {
      // 내 로컬이 더 새롭거나 같다. 다만 R2 키·크기는 서버가 정답이므로 달라진 것만 맞춰 둔다.
      const nextR2 = serverR2 || local.r2Key || '';
      const nextSize = serverSize || local.fileSize || 0;
      if ((local.r2Key || '') !== nextR2 || (local.fileSize || 0) !== nextSize) {
        booksToPut.push({ ...local, r2Key: nextR2, fileSize: nextSize });
      }
      continue;
    }
    if (local) {
      if (rb.deleted && local.hasFile !== false) filesToDelete.push(local.id);
      booksToPut.push({
        ...local,
        title: rb.title ?? local.title,
        author: rb.author ?? local.author,
        pageCount: rb.pageCount ?? local.pageCount,
        lastPage: rb.lastPage ?? local.lastPage,
        createdAt: rb.createdAt ?? local.createdAt,
        updatedAt: rb.updatedAt ?? local.updatedAt,
        deleted: rb.deleted ? 1 : 0,
        // 표지는 로컬에 있으면 로컬 것 유지, 없으면 서버 것
        cover: local.cover || rb.cover || null,
        // 파일·파일 이름은 기기에만 있는 정보라 보존 (서버에서 지운 책은 파일도 내린다)
        hasFile: rb.deleted ? false : local.hasFile,
        filename: local.filename,
        size: rb.deleted ? 0 : local.size,
        r2Key: serverR2 || local.r2Key || '',
        fileSize: serverSize || local.fileSize || 0,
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
        cover: rb.cover || null,
        filename: '',
        size: serverSize,
        r2Key: serverR2,
        fileSize: serverSize,
        cloudOnly: !!serverR2,
      });
    }
  }
  await db.putBooks(booksToPut);
  for (const id of filesToDelete) {
    await db.deleteFile(id).catch(() => {});
  }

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

  const remoteBooks = data.books || [];
  const info = {
    at: Date.now(),
    serverTime: data.serverTime || null,
    books: remoteBooks.filter((b) => !b.deleted).length,
    highlights: (data.highlights || []).filter((h) => !h.deleted).length,
    r2Books: remoteBooks.filter((b) => !b.deleted && b.r2Key).length,
    pulled: booksToPut.length + hlsToPut.length,
  };
  setLastSync(info);
  return info;
}

// ── PDF 원본 (R2) ──────────────────────────
// 업로드: XHR로 올려 진행률(0..1)을 받는다.
export function uploadPdf(cfg, bookId, data, onProgress) {
  return new Promise((resolve, reject) => {
    const base = normalizeBase(cfg && cfg.apiUrl);
    if (!base) { reject(new Error('Worker 서버 주소를 먼저 넣어 주세요.')); return; }
    if (!cfg.token) { reject(new Error('로그인이 필요해요.')); return; }
    const blob = data instanceof Blob ? data : new Blob([data], { type: 'application/pdf' });
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', base + '/books/' + encodeURIComponent(bookId) + '/pdf');
    xhr.setRequestHeader('Authorization', 'Bearer ' + cfg.token);
    xhr.setRequestHeader('Content-Type', 'application/pdf');
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => {
      if (onProgress && e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total, e.loaded, e.total);
    };
    xhr.onload = () => {
      let body = xhr.response;
      if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { body = null; } }
      if (xhr.status >= 200 && xhr.status < 300 && body && body.ok) resolve(body);
      else reject(httpError(xhr.status, body));
    };
    xhr.onerror = () => reject(new Error('PDF를 올리지 못했어요. Worker 주소와 네트워크를 확인해 주세요.'));
    xhr.onabort = () => reject(new Error('PDF 올리기를 멈췄어요.'));
    xhr.send(blob);
  });
}

// 내려받기: fetch 스트림을 읽으며 진행률(0..1)을 받는다.
export async function downloadPdf(cfg, bookId, onProgress) {
  const base = normalizeBase(cfg && cfg.apiUrl);
  if (!base) throw new Error('Worker 서버 주소를 먼저 넣어 주세요.');
  if (!cfg.token) throw new Error('로그인이 필요해요.');
  let res;
  try {
    res = await fetch(base + '/books/' + encodeURIComponent(bookId) + '/pdf', {
      headers: { Authorization: 'Bearer ' + cfg.token },
      cache: 'no-store',
    });
  } catch (_) {
    throw networkError();
  }
  if (!res.ok) {
    let data = null;
    try { data = await res.json(); } catch (_) { /* not json */ }
    throw httpError(res.status, data);
  }
  const total = parseInt(res.headers.get('content-length') || '0', 10) || 0;
  if (res.body && res.body.getReader) {
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      if (onProgress) onProgress(total ? Math.min(1, loaded / total) : 0.5, loaded, total);
    }
    const out = new Uint8Array(loaded);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.byteLength; }
    if (onProgress) onProgress(1, loaded, total || loaded);
    return out.buffer;
  }
  const buf = await res.arrayBuffer();
  if (onProgress) onProgress(1, buf.byteLength, buf.byteLength);
  return buf;
}

export async function deletePdf(cfg, bookId) {
  const base = normalizeBase(cfg && cfg.apiUrl);
  if (!base) throw new Error('Worker 서버 주소를 먼저 넣어 주세요.');
  if (!cfg.token) throw new Error('로그인이 필요해요.');
  const data = await apiRequest(base, '/books/' + encodeURIComponent(bookId) + '/pdf', {
    method: 'DELETE',
    token: cfg.token,
  });
  if (!data || data.ok !== true) throw new Error('R2에서 PDF를 지우지 못했어요.');
  return data;
}
