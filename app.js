// 조용한 책장 · Quiet Reader
// 순백 무채색 웹 PDF 리더 — 회색 하이라이트, 메모, 노션용 복사, JSON 백업, Cloudflare 동기화

import * as pdfjsLib from './vendor/pdfjs/pdf.min.mjs';
import * as db from './db.js';
import {
  loadCloudConfig, saveCloudConfig, isLoggedIn, normalizeBase, getLastSync,
  testConnection, signup, login, logout, fetchMe, runSync, uploadPdf, downloadPdf, deletePdf,
} from './sync.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdfjs/pdf.worker.min.mjs';

// ── 상수 ─────────────────────────────────
const SHADE_COLORS = { grey1: '#E5E7EB', grey2: '#D1D5DB', slate: '#CBD5E1' };
const SHADE_LABELS = { grey1: '연회색', grey2: '중간 회색', slate: '차분한 슬레이트' };
const SHADES = Object.keys(SHADE_COLORS);
const FONTS = ['gaegu', 'dongle', 'jua', 'gowun'];
const PREFS_KEY = 'qr-prefs-v1';
const HINT_KEY = 'qr-hint-seen-v1';
const PDF_OPTIONS = {
  cMapUrl: './vendor/pdfjs/cmaps/',
  cMapPacked: true,
  standardFontDataUrl: './vendor/pdfjs/standard_fonts/',
  wasmUrl: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@5.7.284/wasm/',
};

// ── 상태 ─────────────────────────────────
const state = {
  view: 'library',
  books: [],
  book: null,
  pdfDoc: null,
  pageCount: 0,
  page: 1,
  zoom: 1,
  fitScale: 1,
  highlights: [],
  pendingSel: null,
  shade: 'grey1',
  editingId: null,
  popShade: 'grey1',
  editingNoteId: null,
  prefs: { font: 'gaegu', theme: 'auto' },
  cloud: { apiUrl: '', token: '', user: null },
  authTab: 'login',
  cloudBusy: false,
  transfers: new Map(),
  uploadErrors: new Map(),
  attachToBook: null,
  drawerOpen: false,
  toolbarTouching: false,
};

let renderSeq = 0;
let activeRenderTask = null;
let activeTextLayer = null;
let saveTimer = null;
let toastTimer = null;
let selTimer = null;
let hintTimer = null;
let resizeTimer = null;
let cloudPushTimer = null;
let toastThrottleAt = 0;

const els = {};

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10));
const normTitle = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function pad2(n) { return String(n).padStart(2, '0'); }
function fmtDateTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return `${d.getMonth() + 1}월 ${d.getDate()}일 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function stamp() {
  const d = new Date();
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

function toast(msg, ms = 2200) {
  if (els.readerHint) els.readerHint.classList.add('hide');
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, ms);
}

// ── 환경 설정 (글꼴·테마) ─────────────────
function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    return {
      font: FONTS.includes(p.font) ? p.font : 'gaegu',
      theme: ['light', 'dark', 'auto'].includes(p.theme) ? p.theme : 'auto',
    };
  } catch (_) {
    return { font: 'gaegu', theme: 'auto' };
  }
}
function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(state.prefs)); } catch (_) { /* noop */ }
}
function effectiveTheme(theme = state.prefs.theme) {
  if (theme === 'auto') {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return theme;
}
function applyPrefs() {
  const html = document.documentElement;
  html.dataset.font = state.prefs.font;
  html.dataset.theme = effectiveTheme();
  html.dataset.themePref = state.prefs.theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', html.dataset.theme === 'dark' ? '#111113' : '#FFFFFF');
  syncPrefsUI();
}
function setPrefs(patch) {
  state.prefs = { ...state.prefs, ...patch };
  savePrefs();
  applyPrefs();
}
function syncPrefsUI() {
  if (!els.fontOptions) return;
  for (const card of els.fontOptions.querySelectorAll('[data-font]')) {
    card.classList.toggle('active', card.dataset.font === state.prefs.font);
    card.setAttribute('aria-pressed', card.dataset.font === state.prefs.font ? 'true' : 'false');
  }
  for (const b of els.themeOptions.querySelectorAll('[data-theme]')) {
    b.classList.toggle('active', b.dataset.theme === state.prefs.theme);
    b.setAttribute('aria-pressed', b.dataset.theme === state.prefs.theme ? 'true' : 'false');
  }
}

// ── 모달 ─────────────────────────────────
function anyModalOpen() {
  return !els.fontModal.hidden || !els.syncModal.hidden;
}
function openModal(which) {
  closeModal();
  els.modalBackdrop.hidden = false;
  els[which].hidden = false;
  if (which === 'syncModal') {
    els.cloudUrl.value = state.cloud.apiUrl || '';
    updateCloudUI();
    verifyCloudSession();
  }
  if (which === 'fontModal') syncPrefsUI();
}
function closeModal() {
  els.fontModal.hidden = true;
  els.syncModal.hidden = true;
  els.modalBackdrop.hidden = true;
}

// ── 서재 ─────────────────────────────────
async function refreshLibrary() {
  const all = await db.getAllBooks();
  state.books = all
    .filter((b) => !b.deleted)
    .sort((a, b) => (b.lastOpenedAt || b.updatedAt || 0) - (a.lastOpenedAt || a.updatedAt || 0));
  renderLibrary();
}

function renderLibrary() {
  const books = state.books;
  els.libCount.textContent = `${books.length}권`;
  els.emptyState.hidden = books.length > 0;
  els.bookGrid.hidden = books.length === 0;
  if (!books.length) { els.bookGrid.replaceChildren(); return; }
  const loggedIn = isLoggedIn(state.cloud);

  els.bookGrid.innerHTML = books.map((b) => {
    const total = b.pageCount || 0;
    const page = clamp(b.lastPage || 1, 1, Math.max(1, total));
    const pct = total ? Math.round((page / total) * 100) : 0;
    const hasLocal = b.hasFile !== false;
    const inCloud = loggedIn && !!b.r2Key;
    const transfer = state.transfers.get(b.id);
    const uploadFailed = loggedIn && hasLocal && !inCloud && state.uploadErrors.has(b.id);
    const cover = b.cover ? `<img src="${b.cover}" alt="" draggable="false" />` : `<span class="cover-placeholder">${esc(b.title)}</span>`;

    let badge = '';
    if (transfer && transfer.kind === 'download') {
      badge = `<span class="cover-badge busy">☁ 내려받는 중 ${Math.round((transfer.ratio || 0) * 100)}%</span>`;
    } else if (transfer && transfer.kind === 'upload') {
      badge = `<span class="cover-badge busy">☁ 올리는 중 ${Math.round((transfer.ratio || 0) * 100)}%</span>`;
    } else if (inCloud && !hasLocal) {
      badge = `<span class="cover-badge cloud">☁ 클라우드</span>`;
    } else if (inCloud && hasLocal) {
      badge = `<span class="cover-badge cloud" title="PDF 원본이 R2에 올라가 있어요">☁ R2 백업</span>`;
    } else if (uploadFailed) {
      badge = `<span class="cover-badge pending" title="R2에 아직 올라가지 않았어요. 지금 동기화로 다시 시도해요">☁ 대기</span>`;
    }

    let meta;
    const uploadingNow = !!(transfer && transfer.kind === 'upload');
    if (!hasLocal && inCloud) meta = total ? `${page} / ${total}쪽 (${pct}%)` : 'PDF 원본이 클라우드에 있어요';
    else if (!hasLocal) meta = 'PDF 파일 없음, 눌러서 다시 담기';
    else if (loggedIn && !inCloud && !uploadingNow) meta = total ? `${page} / ${total}쪽 (${pct}%) · R2 올리기 전` : 'R2 올리기 전';
    else meta = total ? `${page} / ${total}쪽 (${pct}%)` : '쪽수 정보 없음';

    const action = hasLocal ? '열기' : (inCloud ? '클라우드에서 내려받아 열기' : 'PDF 다시 담기');
    return `
      <article class="book-card" data-id="${esc(b.id)}" tabindex="0" role="button" aria-label="${esc(b.title)} ${action}">
        <div class="cover">${cover}${badge}</div>
        <button class="card-menu-btn" type="button" data-menu="${esc(b.id)}" aria-label="책 메뉴">⋯</button>
        <div class="book-title">${esc(b.title)}</div>
        <div class="book-meta">${esc(meta)}</div>
        <div class="progress" aria-hidden="true"><i style="width:${pct}%"></i></div>
      </article>`;
  }).join('');
}

function closeCardMenus() {
  for (const m of document.querySelectorAll('.card-menu')) m.remove();
  for (const b of document.querySelectorAll('.card-menu-btn.open')) b.classList.remove('open');
}

function openCardMenu(btn, bookId) {
  const existing = btn.parentElement.querySelector('.card-menu');
  closeCardMenus();
  if (existing) return;
  const menu = document.createElement('div');
  menu.className = 'card-menu';
  menu.innerHTML = `
    <button class="menu-item" type="button" data-act="rename">제목 바꾸기</button>
    <button class="menu-item" type="button" data-act="delete">서재에서 지우기</button>`;
  btn.parentElement.appendChild(menu);
  btn.classList.add('open');
  menu.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]');
    if (!act) return;
    e.stopPropagation();
    closeCardMenus();
    if (act.dataset.act === 'rename') startRename(bookId);
    if (act.dataset.act === 'delete') confirmDeleteBook(bookId);
  });
}

function startRename(bookId) {
  const card = els.bookGrid.querySelector(`.book-card[data-id="${CSS.escape(bookId)}"]`);
  const titleEl = card && card.querySelector('.book-title');
  if (!titleEl) return;
  const book = state.books.find((b) => b.id === bookId);
  const input = document.createElement('input');
  input.className = 'rename-input';
  input.value = book ? book.title : titleEl.textContent;
  input.setAttribute('aria-label', '책 제목');
  titleEl.replaceWith(input);
  let armed = false;
  setTimeout(() => { try { input.focus(); input.select(); } catch (_) { /* noop */ } }, 0);
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    if (save) await renameBook(bookId, input.value);
    else await refreshLibrary();
  };
  input.addEventListener('focus', () => { armed = true; });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
    if (e.key === 'Escape') { e.preventDefault(); input.dataset.cancel = '1'; input.blur(); }
  });
  input.addEventListener('blur', () => { if (armed) finish(input.dataset.cancel !== '1'); });
  input.addEventListener('click', (e) => e.stopPropagation());
}

async function renameBook(bookId, newTitle) {
  const title = String(newTitle || '').replace(/\s+/g, ' ').trim();
  const book = await db.getBook(bookId);
  if (!book || !title || title === book.title) { await refreshLibrary(); return; }
  await db.putBook({ ...book, title, updatedAt: Date.now() });
  if (state.book && state.book.id === bookId) {
    state.book = { ...state.book, title };
    els.readerTitle.textContent = title;
    els.readerTitle.title = title;
    document.title = `${title} - 조용한 책장`;
  }
  await refreshLibrary();
  toast('제목을 바꿨어요');
  scheduleCloudPush();
}

function confirmDeleteBook(bookId) {
  const book = state.books.find((b) => b.id === bookId);
  if (!book) return;
  const ok = window.confirm(`「${book.title}」을(를) 서재에서 지울까요?\n이 책의 하이라이트와 메모도 함께 사라져요.`);
  if (!ok) return;
  deleteBook(bookId);
}

async function deleteBook(bookId) {
  const book = await db.getBook(bookId);
  if (!book) return;
  const now = Date.now();
  const hs = await db.getHighlightsForBook(bookId, false);
  for (const h of hs) await db.putHighlight({ ...h, deleted: 1, updatedAt: now });
  await db.putBook({ ...book, deleted: 1, hasFile: false, cover: null, updatedAt: now });
  await db.deleteFile(bookId).catch(() => {});
  // 로그인 상태라면 R2에 올라가 있는 PDF 원본도 함께 정리한다
  if (isLoggedIn(state.cloud) && book.r2Key) {
    try {
      await deletePdf(state.cloud, bookId);
      const fresh = await db.getBook(bookId);
      if (fresh) await db.putBook({ ...fresh, r2Key: '', fileSize: 0 });
    } catch (err) {
      console.warn('r2 delete failed', err);
    }
  }
  state.uploadErrors.delete(bookId);
  state.transfers.delete(bookId);
  await refreshLibrary();
  toast('서재에서 지웠어요');
  scheduleCloudPush();
}

// ── 책 담기 ───────────────────────────────
function pickFileForBook(bookId) {
  state.attachToBook = bookId;
  els.fileInput.click();
}

async function handleFiles(fileList, attachTo = null) {
  const files = Array.from(fileList || []).filter((f) => f && (f.type === 'application/pdf' || /\.pdf$/i.test(f.name)));
  if (!files.length) { toast('PDF 파일만 담을 수 있어요'); return; }
  let firstAttach = attachTo;
  for (const file of files) {
    try {
      const book = await importPdfFile(file, firstAttach);
      firstAttach = null;
      if (!state.books.some((b) => b.id === book.id)) toast(`「${book.title}」을 서재에 담았어요`);
    } catch (err) {
      console.warn('import failed', err);
      toast(`「${file.name}」을 열지 못했어요: ${err && err.message ? err.message : 'PDF를 읽지 못했어요'}`);
    }
  }
  await refreshLibrary();
  if (isLoggedIn(state.cloud)) backgroundPushAndUpload();
}

async function renderCover(doc) {
  try {
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const scale = 220 / base.width;
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(vp.width);
    canvas.height = Math.ceil(vp.height);
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp, background: '#FFFFFF' }).promise;
    return canvas.toDataURL('image/jpeg', 0.72);
  } catch (err) {
    console.warn('cover failed', err);
    return null;
  }
}

function titleFromFilename(name) {
  return String(name || '').replace(/\.pdf$/i, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim() || '제목 없는 책';
}

async function importPdfFile(file, attachBookId = null) {
  const buf = await file.arrayBuffer();
  // pdf.js는 넘긴 버퍼를 워커로 넘기며 detach하므로 복사본으로 연다
  const bytes = new Uint8Array(buf.slice(0));
  const loadingTask = pdfjsLib.getDocument({ data: bytes, ...PDF_OPTIONS });
  let doc;
  try {
    doc = await loadingTask.promise;
  } catch (err) {
    const msg = err && err.message && /password/i.test(err.message) ? '암호가 걸린 PDF예요' : 'PDF를 읽지 못했어요';
    throw new Error(msg);
  }
  try {
    const pageCount = doc.numPages;
    let metaTitle = '';
    let metaAuthor = '';
    try {
      const meta = await doc.getMetadata();
      const info = (meta && meta.info) || {};
      metaTitle = typeof info.Title === 'string' ? info.Title.trim() : '';
      metaAuthor = typeof info.Author === 'string' ? info.Author.trim() : '';
    } catch (_) { /* metadata optional */ }
    const filename = file.name || 'document.pdf';
    const title = (metaTitle && metaTitle.length <= 120) ? metaTitle : titleFromFilename(filename);
    const cover = await renderCover(doc);
    const now = Date.now();

    let book = null;
    if (attachBookId) {
      const b = await db.getBook(attachBookId);
      if (b && !b.deleted) book = b;
    }
    if (!book) {
      // 하이라이트만 먼저 가져온 "파일 없는 책"이 같은 제목으로 있으면 거기에 이어 붙인다
      const all = await db.getAllBooks();
      book = all.find((b) => !b.deleted && b.hasFile === false && (normTitle(b.title) === normTitle(title) || (b.filename && normTitle(titleFromFilename(b.filename)) === normTitle(titleFromFilename(filename))))) || null;
    }
    if (book) {
      book = {
        ...book,
        title: book.title || title,
        author: book.author || metaAuthor,
        filename,
        size: file.size,
        pageCount,
        lastPage: clamp(book.lastPage || 1, 1, Math.max(1, pageCount)),
        hasFile: true,
        cover: cover || book.cover || null,
        updatedAt: now,
      };
    } else {
      book = {
        id: uid(),
        title,
        author: metaAuthor,
        filename,
        size: file.size,
        pageCount,
        lastPage: 1,
        hasFile: true,
        cover,
        createdAt: now,
        updatedAt: now,
        lastOpenedAt: now,
        deleted: 0,
      };
    }
    await db.putFile(book.id, buf);
    await db.putBook(book);
    return book;
  } finally {
    try { doc.destroy(); } catch (_) { /* noop */ }
  }
}

// ── 라우팅 ────────────────────────────────
function parseHash() {
  const h = location.hash || '';
  const m = h.match(/^#\/read\/([^/]+)(?:\/(\d+))?/);
  if (!m) return null;
  return { bookId: decodeURIComponent(m[1]), page: m[2] ? parseInt(m[2], 10) : null };
}

async function route() {
  const r = parseHash();
  if (r) {
    if (state.view === 'reader' && state.book && state.book.id === r.bookId) {
      if (r.page && r.page !== state.page) await goToPage(r.page);
      return;
    }
    await openBook(r.bookId, r.page);
  } else if (state.view === 'reader') {
    await showLibrary();
  } else {
    await refreshLibrary();
  }
}

// ── 리더 열기/닫기 ─────────────────────────
function cancelRendering() {
  renderSeq++;
  if (activeRenderTask) { try { activeRenderTask.cancel(); } catch (_) { /* noop */ } activeRenderTask = null; }
  if (activeTextLayer) { try { activeTextLayer.cancel(); } catch (_) { /* noop */ } activeTextLayer = null; }
}

async function showLibrary() {
  clearTimeout(saveTimer);
  cancelRendering();
  hideSelectionUI();
  closeHlPopover();
  closeDrawer();
  if (state.pdfDoc) { try { await state.pdfDoc.destroy(); } catch (_) { /* noop */ } }
  state.pdfDoc = null;
  state.book = null;
  state.highlights = [];
  state.editingId = null;
  state.pendingSel = null;
  state.view = 'library';
  els.readerView.hidden = true;
  els.libraryView.hidden = false;
  els.hlLayer.replaceChildren();
  els.textLayer.replaceChildren();
  document.title = '조용한 책장 - PDF 하이라이트 리더';
  await refreshLibrary();
}

async function closeReader() {
  await saveProgressNow();
  await showLibrary();
  history.replaceState(null, '', location.pathname + location.search);
}

async function openBook(bookId, pageOpt = null) {
  let book = await db.getBook(bookId);
  if (!book || book.deleted) {
    history.replaceState(null, '', location.pathname + location.search);
    await showLibrary();
    return;
  }
  let data = null;
  try { data = await db.getFile(book.id); } catch (_) { data = null; }
  if (!data && book.r2Key && isLoggedIn(state.cloud)) {
    // 다른 기기에서 올라간 책: R2에서 PDF 원본을 내려받아 IndexedDB에 캐시한 뒤 연다
    try {
      data = await downloadBookPdf(book);
      const fresh = await db.getBook(bookId);
      if (fresh) book = fresh;
    } catch (err) {
      console.warn('download failed', err);
      if (err && err.code === 'unauthorized') handleUnauthorized();
      toast('클라우드에서 PDF를 내려받지 못했어요: ' + (err && err.message ? err.message : '나중에 다시 시도해 주세요'), 3200);
      await showLibrary();
      return;
    }
  }
  if (!data && book.hasFile === false) {
    await showLibrary();
    pickFileForBook(book.id);
    return;
  }
  if (!data) {
    toast('이 책의 PDF 파일이 기기에 없어요. 다시 담아 주세요.');
    await showLibrary();
    return;
  }

  cancelRendering();
  if (state.pdfDoc) { try { await state.pdfDoc.destroy(); } catch (_) { /* noop */ } state.pdfDoc = null; }

  let doc;
  try {
    doc = await pdfjsLib.getDocument({ data: new Uint8Array(data.slice(0)), ...PDF_OPTIONS }).promise;
  } catch (err) {
    console.warn('open failed', err);
    toast('PDF를 열지 못했어요.');
    await showLibrary();
    return;
  }

  state.view = 'reader';
  state.book = book;
  state.pdfDoc = doc;
  state.pageCount = doc.numPages;
  state.page = clamp(pageOpt || book.lastPage || 1, 1, state.pageCount);
  state.zoom = (book.zoom && book.zoom >= 0.5 && book.zoom <= 3) ? book.zoom : 1;
  state.highlights = await db.getHighlightsForBook(book.id);
  state.editingId = null;
  state.editingNoteId = null;
  state.pendingSel = null;

  els.libraryView.hidden = true;
  els.readerView.hidden = false;
  updateReaderChrome();
  history.replaceState(null, '', `#/read/${encodeURIComponent(book.id)}/${state.page}`);
  document.title = `${book.title} - 조용한 책장`;

  await renderPage(state.page);
  scheduleSaveProgress();
  showHint();
}

function updateReaderChrome() {
  if (!state.book) return;
  els.readerTitle.textContent = state.book.title;
  els.readerTitle.title = state.book.title;
  els.pageTotal.textContent = String(state.pageCount);
  els.pageInput.max = String(state.pageCount);
  els.pageInput.value = String(state.page);
  els.zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;
  els.hlCount.textContent = String(state.highlights.length);
  els.btnPrev.disabled = state.page <= 1;
  els.btnNext.disabled = state.page >= state.pageCount;
  els.hlCount.textContent = String(state.highlights.length);
}

function scheduleSaveProgress() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveProgressNow(); }, 320);
}

async function saveProgressNow() {
  clearTimeout(saveTimer);
  if (!state.book || !state.pdfDoc) return;
  const prev = state.book;
  const next = {
    ...prev,
    lastPage: state.page,
    zoom: state.zoom,
    lastOpenedAt: Date.now(),
    updatedAt: Date.now(),
  };
  if (prev.lastPage === next.lastPage && prev.zoom === next.zoom && prev.lastOpenedAt && Date.now() - prev.lastOpenedAt < 1500) return;
  state.book = next;
  try { await db.putBook(next); } catch (err) { console.warn('save progress', err); }
  scheduleCloudPush();
}

// ── 렌더링 ────────────────────────────────
function computeTargetWidth() {
  const cs = getComputedStyle(els.stage);
  const padL = parseFloat(cs.paddingLeft) || 0;
  const padR = parseFloat(cs.paddingRight) || 0;
  const avail = Math.max(220, els.stage.clientWidth - padL - padR);
  const maxW = window.innerWidth <= 720 ? avail : 880;
  return Math.min(avail, maxW);
}

async function renderPage(pageNum) {
  const seq = ++renderSeq;
  if (activeRenderTask) { try { activeRenderTask.cancel(); } catch (_) { /* noop */ } activeRenderTask = null; }
  if (activeTextLayer) { try { activeTextLayer.cancel(); } catch (_) { /* noop */ } activeTextLayer = null; }
  const doc = state.pdfDoc;
  if (!doc) return;
  els.stageNote.hidden = false;
  els.stageNote.textContent = '페이지를 불러오는 중…';

  let page;
  try { page = await doc.getPage(pageNum); } catch (err) {
    if (seq === renderSeq) { console.warn('getPage', err); els.stageNote.textContent = '페이지를 불러오지 못했어요.'; }
    return;
  }
  if (seq !== renderSeq) return;

  const baseVp = page.getViewport({ scale: 1 });
  state.fitScale = computeTargetWidth() / baseVp.width;
  const cssScale = state.fitScale * state.zoom;
  const vp = page.getViewport({ scale: cssScale });
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  const canvas = els.pdfCanvas;
  const ctx = canvas.getContext('2d', { alpha: false });
  canvas.width = Math.max(1, Math.floor(vp.width * dpr));
  canvas.height = Math.max(1, Math.floor(vp.height * dpr));
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const cssW = Math.max(1, Math.floor(vp.width));
  const cssH = Math.max(1, Math.floor(vp.height));
  canvas.style.width = cssW + 'px';
  canvas.style.height = cssH + 'px';
  els.pageFrame.style.width = cssW + 'px';
  els.pageFrame.style.height = cssH + 'px';
  els.pageFrame.style.setProperty('--scale-factor', String(cssScale));

  const task = page.render({
    canvasContext: ctx,
    viewport: vp,
    background: '#FFFFFF',
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
  });
  activeRenderTask = task;
  try {
    await task.promise;
  } catch (err) {
    if (err && err.name === 'RenderingCancelledException') return;
    if (seq === renderSeq) { console.warn('render', err); els.stageNote.textContent = '페이지를 그리지 못했어요.'; }
    return;
  }
  if (seq !== renderSeq) return;
  activeRenderTask = null;

  // 텍스트 레이어
  const textLayerDiv = els.textLayer;
  textLayerDiv.replaceChildren();
  textLayerDiv.className = 'textLayer';
  textLayerDiv.style.setProperty('--scale-factor', String(cssScale));
  try {
    const tl = new pdfjsLib.TextLayer({
      textContentSource: page.streamTextContent(),
      container: textLayerDiv,
      viewport: vp,
    });
    activeTextLayer = tl;
    await tl.render();
  } catch (err) {
    if (err && err.name !== 'AbortException' && err.name !== 'RenderingCancelledException') console.warn('textLayer', err);
  }
  if (seq !== renderSeq) return;
  activeTextLayer = null;

  renderHighlights();
  els.stageNote.hidden = true;
}

async function goToPage(n, { preserveScroll = false } = {}) {
  if (!state.pdfDoc) return;
  const next = clamp(Math.round(Number(n) || 1), 1, state.pageCount);
  hideSelectionUI();
  clearSelection();
  closeHlPopover();
  state.page = next;
  updateReaderChrome();
  await renderPage(state.page);
  if (!preserveScroll) {
    els.stage.scrollTop = 0;
    els.stage.scrollLeft = 0;
  }
  history.replaceState(null, '', `#/read/${encodeURIComponent(state.book.id)}/${state.page}`);
  scheduleSaveProgress();
}

async function setZoom(z) {
  const next = Math.round(clamp(z, 0.5, 3) * 10) / 10;
  if (next === state.zoom) return;
  const stage = els.stage;
  const ratioY = stage.scrollHeight > stage.clientHeight ? stage.scrollTop / Math.max(1, stage.scrollHeight - stage.clientHeight) : 0;
  const ratioX = stage.scrollWidth > stage.clientWidth ? stage.scrollLeft / Math.max(1, stage.scrollWidth - stage.clientWidth) : 0.5;
  state.zoom = next;
  els.zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;
  hideSelectionUI();
  clearSelection();
  await renderPage(state.page);
  stage.scrollTop = ratioY * Math.max(0, stage.scrollHeight - stage.clientHeight);
  stage.scrollLeft = ratioX * Math.max(0, stage.scrollWidth - stage.clientWidth);
  scheduleSaveProgress();
}

// ── 하이라이트 그리기 ──────────────────────
function sortedHighlights() {
  return [...state.highlights].sort((a, b) => {
    if (a.page !== b.page) return a.page - b.page;
    const ay = (a.rects && a.rects[0] && a.rects[0].y) || 0;
    const by = (b.rects && b.rects[0] && b.rects[0].y) || 0;
    return ay - by;
  });
}

function renderHighlights() {
  if (!els.hlLayer) return;
  els.hlLayer.replaceChildren();
  if (!state.book) return;
  const list = state.highlights.filter((h) => !h.deleted && h.page === state.page);
  for (const h of list) {
    const color = SHADE_COLORS[h.color] || SHADE_COLORS.grey1;
    (h.rects || []).forEach((r) => {
      const d = document.createElement('div');
      d.className = 'hl-rect' + (h.note ? ' has-note' : '') + (h._flash ? ' flash' : '');
      d.dataset.id = h.id;
      const pad = 0.0012;
      d.style.left = `${((r.x - pad) * 100).toFixed(3)}%`;
      d.style.top = `${(r.y * 100).toFixed(3)}%`;
      d.style.width = `${((r.w + pad * 2) * 100).toFixed(3)}%`;
      d.style.height = `${(r.h * 100).toFixed(3)}%`;
      d.style.background = color;
      els.hlLayer.appendChild(d);
    });
  }
}

function updateHighlightCount() {
  els.hlCount.textContent = String(state.highlights.length);
  const sub = els.drawerSub;
  if (sub) sub.textContent = `${state.highlights.length}개`;
}

// ── 선택 → 하이라이트 ──────────────────────
function clearSelection() {
  try {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) sel.removeAllRanges();
  } catch (_) { /* noop */ }
}

function intersectRect(a, b) {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.left + a.width, b.left + b.width);
  const bottom = Math.min(a.top + a.height, b.top + b.height);
  if (right - left < 0.5 || bottom - top < 0.5) return null;
  return { left, top, width: right - left, height: bottom - top };
}

function captureSelection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!els.textLayer.contains(range.commonAncestorContainer)) return null;
  const text = sel.toString().replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const frameRect = els.pageFrame.getBoundingClientRect();
  if (frameRect.width < 10 || frameRect.height < 10) return null;
  const raw = [];
  for (const r of Array.from(range.getClientRects())) {
    const clipped = intersectRect(r, frameRect);
    if (!clipped) continue;
    raw.push({
      x: (clipped.left - frameRect.left) / frameRect.width,
      y: (clipped.top - frameRect.top) / frameRect.height,
      w: clipped.width / frameRect.width,
      h: clipped.height / frameRect.height,
      cx: (clipped.left + clipped.width / 2 - frameRect.left) / frameRect.width,
      cy: (clipped.top + clipped.height / 2 - frameRect.top) / frameRect.height,
    });
  }
  if (!raw.length) return null;
  raw.sort((a, b) => (Math.abs(a.cy - b.cy) < 0.006 ? a.x - b.x : a.y - b.y));
  const rects = [];
  for (const r of raw) {
    const prev = rects[rects.length - 1];
    const sameLine = prev && Math.abs(prev.cy - r.cy) < 0.006 && Math.abs(prev.h - r.h) < 0.012;
    const gap = prev ? r.x - (prev.x + prev.w) : Infinity;
    if (sameLine && gap > -0.004 && gap < 0.03) {
      const end = Math.max(prev.x + prev.w, r.x + r.w);
      const newCy = (prev.cy * prev.w + r.cy * r.w) / (prev.w + r.w);
      prev.w = end - prev.x;
      prev.cy = newCy;
      prev.y = Math.min(prev.y, r.y);
      prev.h = Math.max(prev.h, r.h);
    } else {
      rects.push({ x: r.x, y: r.y, w: r.w, h: r.h, cx: r.cx, cy: r.cy });
    }
  }
  return {
    text,
    rects: rects.map((r) => ({
      x: +r.x.toFixed(5), y: +r.y.toFixed(5), w: +r.w.toFixed(5), h: +r.h.toFixed(5),
    })),
  };
}

function queueSelectionCheck(delay = 120) {
  clearTimeout(selTimer);
  selTimer = setTimeout(checkSelection, delay);
}

function checkSelection() {
  if (state.view !== 'reader') return;
  if (!els.notePop.hidden) return; // 메모 입력 중에는 선택이 풀려도 팝오버 유지
  if (anyModalOpen()) return;
  const sel = window.getSelection();
  const collapsed = !sel || sel.isCollapsed || sel.rangeCount === 0;
  if (collapsed) {
    if (state.toolbarTouching) return;
    if (!els.selToolbar.hidden) hideToolbar();
    if (!state.editingId) state.pendingSel = null;
    return;
  }
  const p = captureSelection();
  if (!p) return;
  state.pendingSel = p;
  showSelToolbar();
}

function selectionBounds() {
  if (!state.pendingSel) return null;
  const fr = els.pageFrame.getBoundingClientRect();
  const rs = state.pendingSel.rects.map((r) => ({
    left: fr.left + r.x * fr.width,
    top: fr.top + r.y * fr.height,
    right: fr.left + (r.x + r.w) * fr.width,
    bottom: fr.top + (r.y + r.h) * fr.height,
  }));
  if (!rs.length) return null;
  return {
    left: Math.min(...rs.map((r) => r.left)),
    right: Math.max(...rs.map((r) => r.right)),
    top: Math.min(...rs.map((r) => r.top)),
    bottom: Math.max(...rs.map((r) => r.bottom)),
  };
}

function updateShadeDots() {
  for (const dot of document.querySelectorAll('#selToolbar .dot, #hlPopShades .dot')) {
    const active = dot.dataset.shade === (dot.closest('#hlPopShades') ? state.popShade : state.shade);
    dot.classList.toggle('active', active);
    dot.setAttribute('aria-checked', active ? 'true' : 'false');
  }
}

function showSelToolbar() {
  const b = selectionBounds();
  if (!b) return;
  els.selToolbar.hidden = false;
  updateShadeDots();
  const barW = els.selToolbar.offsetWidth;
  const barH = els.selToolbar.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let x = (b.left + b.right) / 2 - barW / 2;
  x = clamp(x, 8, Math.max(8, vw - barW - 8));
  let y = b.top - barH - 10;
  if (y < 8) y = Math.min(b.bottom + 12, vh - barH - 8);
  els.selToolbar.style.left = `${Math.round(x)}px`;
  els.selToolbar.style.top = `${Math.round(y)}px`;
}

function hideToolbar() {
  els.selToolbar.hidden = true;
}

function hideSelectionUI() {
  hideToolbar();
  if (!els.notePop) return;
  if (!els.notePop.hidden) els.notePop.hidden = true;
}

async function addHighlight({ note = '' } = {}) {
  const sel = state.pendingSel;
  if (!sel || !state.book) return null;
  const now = Date.now();
  const h = {
    id: uid(),
    bookId: state.book.id,
    page: state.page,
    rects: sel.rects,
    text: sel.text,
    note: String(note || '').trim(),
    color: state.shade,
    createdAt: now,
    updatedAt: now,
    deleted: 0,
  };
  await db.putHighlight(h);
  state.highlights.push(h);
  state.pendingSel = null;
  hideToolbar();
  clearSelection();
  renderHighlights();
  updateHighlightCount();
  renderDrawerList();
  hideHint();
  toast(h.note ? '메모와 함께 하이라이트를 칠했어요' : '회색 하이라이트를 칠했어요');
  scheduleCloudPush();
  return h;
}

function openNotePop() {
  if (!state.pendingSel) return;
  hideToolbar();
  const b = selectionBounds();
  els.notePopQuote.textContent = state.pendingSel.text.slice(0, 140);
  els.notePopText.value = '';
  els.notePop.hidden = false;
  const w = els.notePop.offsetWidth;
  const h = els.notePop.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let x = b ? (b.left + b.right) / 2 - w / 2 : vw / 2 - w / 2;
  x = clamp(x, 8, Math.max(8, vw - w - 8));
  let y = b ? b.bottom + 12 : 80;
  if (y + h > vh - 8) y = b ? Math.max(8, b.top - h - 12) : Math.max(8, vh - h - 8);
  els.notePop.style.left = `${Math.round(x)}px`;
  els.notePop.style.top = `${Math.round(y)}px`;
  setTimeout(() => { try { els.notePopText.focus({ preventScroll: true }); } catch (_) { /* noop */ } }, 30);
}

function closeNotePop() {
  els.notePop.hidden = true;
  state.pendingSel = null;
  clearSelection();
  hideToolbar();
}

// ── 기존 하이라이트 팝오버 ─────────────────
function openHlPopover(h, cx, cy) {
  state.editingId = h.id;
  state.popShade = SHADE_COLORS[h.color] ? h.color : 'grey1';
  els.hlPopQuote.textContent = h.text.slice(0, 160);
  els.hlPopNote.value = h.note || '';
  updateShadeDots();
  els.hlPop.hidden = false;
  const w = els.hlPop.offsetWidth;
  const hgt = els.hlPop.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let x = clamp(cx + 12, 8, Math.max(8, vw - w - 8));
  let y = clamp(cy + 12, 8, Math.max(8, vh - hgt - 8));
  if (cx + 12 + w > vw - 8) x = clamp(cx - w - 12, 8, Math.max(8, vw - w - 8));
  if (cy + 12 + hgt > vh - 8) y = clamp(cy - hgt - 12, 8, Math.max(8, vh - hgt - 8));
  els.hlPop.style.left = `${Math.round(x)}px`;
  els.hlPop.style.top = `${Math.round(y)}px`;
}

function closeHlPopover() {
  if (!els.hlPop) return;
  els.hlPop.hidden = true;
  state.editingId = null;
}

async function saveHlPopover() {
  const id = state.editingId;
  if (!id) { closeHlPopover(); return; }
  const h = state.highlights.find((x) => x.id === id);
  if (!h) { closeHlPopover(); return; }
  const next = { ...h, note: els.hlPopNote.value.trim(), color: state.popShade, updatedAt: Date.now() };
  await db.putHighlight(next);
  state.highlights = state.highlights.map((x) => (x.id === id ? next : x));
  renderHighlights();
  renderDrawerList();
  closeHlPopover();
  toast('하이라이트를 고쳤어요');
  scheduleCloudPush();
}

async function deleteHighlight(id) {
  const h = state.highlights.find((x) => x.id === id);
  if (!h) return;
  await db.putHighlight({ ...h, deleted: 1, updatedAt: Date.now() });
  state.highlights = state.highlights.filter((x) => x.id !== id);
  if (state.editingId === id) closeHlPopover();
  if (state.editingNoteId === id) state.editingNoteId = null;
  renderHighlights();
  updateHighlightCount();
  renderDrawerList();
  toast('하이라이트를 지웠어요');
  scheduleCloudPush();
}

// ── 드로어 ────────────────────────────────
function openDrawer() {
  renderDrawerList();
  els.drawer.classList.add('open');
  els.drawer.setAttribute('aria-hidden', 'false');
  els.drawerBackdrop.hidden = false;
  state.drawerOpen = true;
  hideSelectionUI();
  closeHlPopover();
}
function closeDrawer() {
  if (!els.drawer) return;
  els.drawer.classList.remove('open');
  els.drawer.setAttribute('aria-hidden', 'true');
  els.drawerBackdrop.hidden = true;
  state.drawerOpen = false;
  state.editingNoteId = null;
}

function renderDrawerList() {
  if (!els.hlList) return;
  updateHighlightCount();
  const hs = sortedHighlights();
  if (!hs.length) {
    els.hlList.innerHTML = '<div class="hl-empty">아직 하이라이트가 없어요.<br/>문장을 드래그해서 회색으로 칠해 보세요.</div>';
    return;
  }
  els.hlList.innerHTML = hs.map((h) => {
    const editing = state.editingNoteId === h.id;
    const swatch = `<span class="hl-swatch" data-shade="${esc(h.color)}" aria-hidden="true"></span>`;
    const noteView = h.note ? `<div class="hl-note">${esc(h.note)}</div>` : '';
    const noteEdit = editing
      ? `<div class="hl-edit">
           <textarea class="textarea" data-note-input rows="2" placeholder="메모">${esc(h.note || '')}</textarea>
           <div class="pop-actions">
             <button class="btn ghost small" type="button" data-cancelnote="1">취소</button>
             <button class="btn ink small" type="button" data-savenote="${esc(h.id)}">저장</button>
           </div>
         </div>`
      : noteView;
    return `
      <div class="hl-item" data-id="${esc(h.id)}">
        <div class="hl-item-top">
          <button class="hl-page" type="button" data-jump="${esc(h.id)}" aria-label="${h.page}쪽으로 이동">p.${h.page}</button>
          ${swatch}
          <span class="hl-item-actions">
            <button class="link-btn" type="button" data-editnote="${esc(h.id)}">${h.note ? '메모 수정' : '메모'}</button>
            <button class="link-btn" type="button" data-del="${esc(h.id)}">삭제</button>
          </span>
        </div>
        <div class="hl-quote" data-jump="${esc(h.id)}">${esc(h.text)}</div>
        ${noteEdit}
      </div>`;
  }).join('');
}

async function jumpToHighlight(id) {
  const h = state.highlights.find((x) => x.id === id);
  if (!h) return;
  closeDrawer();
  if (h.page !== state.page) {
    await goToPage(h.page);
  } else {
    hideSelectionUI();
    clearSelection();
    closeHlPopover();
  }
  // 해당 위치가 보이도록 스크롤
  const first = h.rects && h.rects[0];
  if (first) {
    const frameTop = els.pageFrame.offsetTop;
    const y = frameTop + first.y * els.pageFrame.offsetHeight;
    const target = y - els.stage.clientHeight * 0.3;
    if (target > 0) els.stage.scrollTo({ top: target, behavior: 'smooth' });
  }
  // 잠깐 깜빡여 위치를 알려 줌
  const rectEls = els.hlLayer.querySelectorAll(`.hl-rect[data-id="${CSS.escape(id)}"]`);
  rectEls.forEach((el) => el.classList.add('flash'));
  setTimeout(() => { rectEls.forEach((el) => el.classList.remove('flash')); }, 1200);
}

// ── 내보내기 ──────────────────────────────
function buildMarkdown() {
  const title = state.book ? state.book.title : '조용한 책장';
  const hs = sortedHighlights();
  const lines = [`# ${title}`, '', `> 하이라이트 ${hs.length}개`, ''];
  if (!hs.length) {
    lines.push('(아직 하이라이트가 없어요)');
    return lines.join('\n') + '\n';
  }
  let lastPage = null;
  for (const h of hs) {
    if (h.page !== lastPage) { lines.push(`## p.${h.page}`, ''); lastPage = h.page; }
    const quote = String(h.text || '').replace(/\s*\n\s*/g, ' ').trim();
    lines.push(`- "${quote}"`);
    if (h.note) lines.push(`    - 메모: ${String(h.note).replace(/\s*\n\s*/g, ' ')}`);
  }
  return lines.join('\n') + '\n';
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) { /* fallthrough */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (_) {
    return false;
  }
}

async function copyMarkdown() {
  const md = buildMarkdown();
  const ok = await copyText(md);
  if (!ok) { toast('복사하지 못했어요. 브라우저 권한을 확인해 주세요'); return; }
  toast(`노션용 텍스트를 복사했어요 (하이라이트 ${state.highlights.length}개)`);
  const btn = els.btnCopyMd;
  const old = btn.textContent;
  btn.textContent = '복사됨 ✓';
  setTimeout(() => { btn.textContent = old; }, 1500);
}

async function exportJson() {
  const books = (await db.getAllBooks()).filter((b) => !b.deleted).map((b) => ({
    id: b.id, title: b.title, author: b.author || '', pageCount: b.pageCount || 0,
    lastPage: b.lastPage || 1, createdAt: b.createdAt || 0, updatedAt: b.updatedAt || 0, deleted: 0,
  }));
  const highlights = (await db.getAllHighlights(false)).filter((h) => !h.deleted).map((h) => ({
    id: h.id, bookId: h.bookId, page: h.page, text: h.text || '', note: h.note || '',
    color: h.color || 'grey1', rects: h.rects || [], createdAt: h.createdAt || 0,
    updatedAt: h.updatedAt || 0, deleted: 0,
  }));
  const payload = { app: 'quiet-reader', version: 1, exportedAt: new Date().toISOString(), books, highlights };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `quiet-reader-backup-${stamp()}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
  toast(`백업 파일을 내려받았어요 (하이라이트 ${highlights.length}개)`);
}

async function importJsonFile(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch (_) { throw new Error('JSON 파일을 읽지 못했어요'); }
  if (!data || data.app !== 'quiet-reader' || !Array.isArray(data.highlights)) {
    throw new Error('조용한 책장 백업 파일이 아니에요');
  }
  const existingBooks = await db.getAllBooks();
  const byId = new Map(existingBooks.map((b) => [b.id, b]));
  const byTitle = new Map(existingBooks.filter((b) => !b.deleted).map((b) => [normTitle(b.title), b]));
  const bookIdMap = new Map();
  let addedBooks = 0;
  for (const ib of Array.isArray(data.books) ? data.books : []) {
    if (!ib || !ib.id) continue;
    if (byId.has(ib.id)) { bookIdMap.set(ib.id, ib.id); continue; }
    const match = byTitle.get(normTitle(ib.title));
    if (match) { bookIdMap.set(ib.id, match.id); continue; }
    const ghost = {
      id: ib.id,
      title: ib.title || '제목 없는 책',
      author: ib.author || '',
      pageCount: ib.pageCount || 0,
      lastPage: ib.lastPage || 1,
      createdAt: ib.createdAt || Date.now(),
      updatedAt: ib.updatedAt || Date.now(),
      deleted: 0,
      hasFile: false,
      cover: null,
      filename: '',
      size: 0,
    };
    await db.putBook(ghost);
    byId.set(ghost.id, ghost);
    addedBooks++;
  }
  const existingH = new Map((await db.getAllHighlights(true)).map((h) => [h.id, h]));
  const toPut = [];
  let added = 0;
  let updated = 0;
  let skipped = 0;
  for (const ih of data.highlights) {
    if (!ih || !ih.id || !ih.bookId) continue;
    const mapped = bookIdMap.get(ih.bookId) || ih.bookId;
    if (!byId.has(mapped)) { skipped++; continue; }
    const local = existingH.get(ih.id);
    if (local && (local.updatedAt || 0) >= (ih.updatedAt || 0)) continue;
    toPut.push({
      id: ih.id,
      bookId: mapped,
      page: ih.page || 1,
      text: ih.text || '',
      note: ih.note || '',
      color: SHADE_COLORS[ih.color] ? ih.color : 'grey1',
      rects: Array.isArray(ih.rects) ? ih.rects : [],
      createdAt: ih.createdAt || Date.now(),
      updatedAt: ih.updatedAt || Date.now(),
      deleted: 0,
    });
    if (local) updated++; else added++;
  }
  await db.putHighlights(toPut);
  if (state.book) {
    state.highlights = await db.getHighlightsForBook(state.book.id);
    renderHighlights();
    updateReaderChrome();
    renderDrawerList();
  }
  await refreshLibrary();
  const parts = [`하이라이트 ${added + updated}개`];
  if (addedBooks) parts.push(`책 ${addedBooks}권`);
  if (skipped) parts.push(`건너뜀 ${skipped}개`);
  toast(`가져왔어요: ${parts.join(', ')}`);
}

// ── 클라우드 로그인 / 동기화 ───────────────
function updateCloudStatusLine(extra = null, kind = '') {
  const el = els.syncStatus;
  if (!el) return;
  el.classList.remove('ok', 'err');
  if (kind) el.classList.add(kind);
  if (extra) { el.textContent = extra; return; }
  if (!isLoggedIn(state.cloud)) {
    el.textContent = state.cloud.apiUrl
      ? '로그인 전, 이 기기에만 저장 중'
      : '서버 주소를 넣고 로그인하면 기기끼리 이어져요. 지금은 이 기기에만 저장 중';
    return;
  }
  const last = getLastSync();
  const cloudCount = (state.books || []).filter((b) => !b.deleted && b.r2Key).length;
  const r2part = cloudCount ? ` · R2 PDF ${cloudCount}개` : '';
  if (last && last.at) {
    el.textContent = `동기화됨 · 마지막 ${fmtDateTime(last.at)} · 책 ${last.books}권 · 하이라이트 ${last.highlights}개${r2part}`;
  } else {
    el.textContent = '로그인됨, 아직 동기화 전이에요. 지금 동기화를 눌러 주세요.';
  }
}

function updateCloudUI() {
  const logged = isLoggedIn(state.cloud);
  if (els.cloudAuth) els.cloudAuth.hidden = logged;
  if (els.cloudAccount) els.cloudAccount.hidden = !logged;
  if (els.cloudAccountEmail) els.cloudAccountEmail.textContent = logged ? state.cloud.user.email : '';
  if (els.cloudDot) els.cloudDot.hidden = !logged;
  if (els.cloudUrl && document.activeElement !== els.cloudUrl) els.cloudUrl.value = state.cloud.apiUrl || '';
  if (els.cloudAuthTabs) {
    for (const b of els.cloudAuthTabs.querySelectorAll('[data-authtab]')) {
      const active = b.dataset.authtab === state.authTab;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }
  if (els.btnCloudAuthSubmit) els.btnCloudAuthSubmit.textContent = state.authTab === 'signup' ? '회원가입' : '로그인';
  if (els.cloudPwHint) els.cloudPwHint.textContent = state.authTab === 'signup' ? '8자 이상' : '가입한 비밀번호';
  if (els.cloudPassword) els.cloudPassword.setAttribute('autocomplete', state.authTab === 'signup' ? 'new-password' : 'current-password');
  updateCloudStatusLine();
}

function readCloudUrl() {
  return normalizeBase(els.cloudUrl ? els.cloudUrl.value : '');
}

function setSyncButtonsBusy(busy) {
  // 동기화 중에는 '지금 동기화'만 잠그고, 주소 저장·연결 확인·로그아웃은 그대로 쓸 수 있게 둔다
  if (els.btnSyncNow) {
    els.btnSyncNow.disabled = !!busy;
    els.btnSyncNow.textContent = busy ? '동기화 중…' : '지금 동기화';
  }
}

async function withCloudBusy(btn, fn) {
  const buttons = [els.btnCloudUrlSave, els.btnCloudTest, els.btnCloudAuthSubmit, els.btnSyncNow, els.btnCloudLogout].filter(Boolean);
  buttons.forEach((b) => { b.disabled = true; });
  const old = btn ? btn.textContent : '';
  if (btn) btn.textContent = '처리 중…';
  try { await fn(); } finally {
    buttons.forEach((b) => { b.disabled = false; });
    // 상태 문구는 호출한 쪽이 직접 정한다 (성공/실패 메시지를 before 에서 덮지 않게)
    if (btn && btn !== els.btnCloudAuthSubmit) btn.textContent = old;
    if (els.btnCloudAuthSubmit) els.btnCloudAuthSubmit.textContent = state.authTab === 'signup' ? '회원가입' : '로그인';
  }
}

function setCloudProgress(label, ratio) {
  if (!els.syncProgress) return;
  if (!label) {
    els.syncProgress.hidden = true;
    els.syncProgressPct.textContent = '';
    els.syncProgressBar.classList.remove('indeterminate');
    els.syncProgressBar.style.width = '0%';
    return;
  }
  els.syncProgress.hidden = false;
  els.syncProgressLabel.textContent = label;
  if (ratio === null || ratio === undefined) {
    els.syncProgressPct.textContent = '';
    els.syncProgressBar.classList.add('indeterminate');
  } else {
    els.syncProgressBar.classList.remove('indeterminate');
    const pct = Math.round(clamp(ratio, 0, 1) * 100);
    els.syncProgressPct.textContent = pct + '%';
    els.syncProgressBar.style.width = pct + '%';
  }
}

// 책 카드의 진행 배지(올리는 중/내려받는 중 %)를 갱신한다
function setTransfer(bookId, info) {
  const prev = state.transfers.get(bookId);
  const ratio = typeof info.ratio === 'number' ? clamp(info.ratio, 0, 1) : 0;
  const next = { ...info, ratio };
  state.transfers.set(bookId, next);
  const prevPct = prev && prev.kind === next.kind ? Math.round((prev.ratio || 0) * 100) : -1;
  const nextPct = Math.round(ratio * 100);
  if (prevPct !== nextPct) renderLibrary();
  renderTransferBar();
  if (next.kind === 'download' && prevPct !== nextPct) {
    const now = Date.now();
    if (now - toastThrottleAt > 450 || nextPct >= 100) {
      toastThrottleAt = now;
      toast(`☁ PDF 내려받는 중 ${nextPct}%`, 1500);
    }
  }
}

function clearTransfer(bookId) {
  state.transfers.delete(bookId);
  renderLibrary();
  renderTransferBar();
}

function renderTransferBar() {
  if (!els.syncProgress || state.cloudBusy) return;
  const active = [...state.transfers.entries()][0];
  if (!active) { setCloudProgress(null); return; }
  const [id, t] = active;
  const book = state.books.find((b) => b.id === id);
  const name = book ? book.title : '';
  const what = t.kind === 'upload' ? 'PDF를 R2에 올리는 중' : 'R2에서 PDF를 내려받는 중';
  setCloudProgress(`${what}${name ? ' · ' + name : ''}`, t.ratio || 0);
}

// ── 계정 ─────────────────────────────────
async function onCloudUrlSave() {
  const url = readCloudUrl();
  state.cloud = saveCloudConfig({ ...state.cloud, apiUrl: url });
  els.cloudUrl.value = state.cloud.apiUrl;
  updateCloudUI();
  toast(state.cloud.apiUrl ? 'Worker 주소를 저장했어요' : 'Worker 주소를 비웠어요');
}

async function onCloudTest() {
  await withCloudBusy(els.btnCloudTest, async () => {
    try {
      await testConnection(readCloudUrl());
      updateCloudStatusLine('연결됐어요. Worker가 살아 있고 R2·D1 바인딩도 준비돼 있어요', 'ok');
    } catch (err) {
      updateCloudStatusLine(err.message || '연결하지 못했어요', 'err');
    }
  });
}

function onCloudAuthTab(e) {
  const b = e.target.closest('[data-authtab]');
  if (!b) return;
  state.authTab = b.dataset.authtab === 'signup' ? 'signup' : 'login';
  updateCloudUI();
}

async function onCloudAuthSubmit(e) {
  if (e) e.preventDefault();
  const apiUrl = readCloudUrl();
  const email = els.cloudEmail.value.trim();
  const password = els.cloudPassword.value;
  if (!apiUrl) { updateCloudStatusLine('Worker 서버 주소를 먼저 넣어 주세요.', 'err'); els.cloudUrl.focus(); return; }
  if (!email) { updateCloudStatusLine('이메일을 넣어 주세요.', 'err'); els.cloudEmail.focus(); return; }
  if (!password) { updateCloudStatusLine('비밀번호를 넣어 주세요.', 'err'); els.cloudPassword.focus(); return; }
  if (state.authTab === 'signup' && password.length < 8) {
    updateCloudStatusLine('비밀번호는 8자 이상으로 정해 주세요.', 'err');
    els.cloudPassword.focus();
    return;
  }
  const isSignup = state.authTab === 'signup';
  await withCloudBusy(els.btnCloudAuthSubmit, async () => {
    try {
      const res = isSignup ? await signup(apiUrl, email, password) : await login(apiUrl, email, password);
      state.cloud = saveCloudConfig({ apiUrl, token: res.token, user: res.user });
      els.cloudPassword.value = '';
      els.cloudUrl.value = state.cloud.apiUrl;
      updateCloudUI();
      toast(isSignup ? '계정을 만들고 로그인했어요' : '로그인했어요');
      await cloudSyncNow({ auto: true });
    } catch (err) {
      updateCloudStatusLine(err.message || '로그인하지 못했어요', 'err');
    }
  });
}

async function onCloudLogout() {
  const cur = state.cloud;
  await logout(cur.apiUrl, cur.token);
  state.cloud = saveCloudConfig({ apiUrl: cur.apiUrl, token: '', user: null });
  state.transfers.clear();
  state.uploadErrors.clear();
  updateCloudUI();
  renderLibrary();
  toast('로그아웃했어요. 이 기기에 담긴 책과 하이라이트는 그대로 남아요');
}

let verifyingSession = false;
async function verifyCloudSession() {
  if (!isLoggedIn(state.cloud) || verifyingSession) return;
  verifyingSession = true;
  try {
    const data = await fetchMe(state.cloud.apiUrl, state.cloud.token);
    if (data.user && data.user.email && data.user.email !== state.cloud.user.email) {
      state.cloud = saveCloudConfig({ ...state.cloud, user: { id: data.user.id || '', email: data.user.email } });
      updateCloudUI();
    }
  } catch (err) {
    if (err && err.code === 'unauthorized') handleUnauthorized();
  } finally {
    verifyingSession = false;
  }
}

function handleUnauthorized() {
  if (!state.cloud.token) return;
  const apiUrl = state.cloud.apiUrl;
  state.cloud = saveCloudConfig({ apiUrl, token: '', user: null });
  updateCloudUI();
  renderLibrary();
  toast('로그인이 만료됐어요. 다시 로그인해 주세요', 2800);
}

// ── PDF 업로드 / 내려받기 ───────────────────
async function uploadBookPdf(book) {
  if (!isLoggedIn(state.cloud)) return false;
  if (!book || book.deleted || book.hasFile === false || book.r2Key) return false;
  if (state.transfers.has(book.id)) return false;
  const buf = await db.getFile(book.id).catch(() => null);
  if (!buf) return false;
  state.uploadErrors.delete(book.id);
  setTransfer(book.id, { kind: 'upload', ratio: 0 });
  try {
    const res = await uploadPdf(state.cloud, book.id, new Blob([buf], { type: 'application/pdf' }), (ratio) => {
      setTransfer(book.id, { kind: 'upload', ratio });
      // 동기화 전체 진행 중(cloudBusy)에는 renderTransferBar 가 쉬므로 모달 진행률을 직접 갱신한다
      setCloudProgress(`PDF를 R2에 올리는 중 · ${book.title}`, ratio);
    });
    const fresh = await db.getBook(book.id);
    if (fresh) {
      await db.putBook({
        ...fresh,
        r2Key: res.r2Key || `${state.cloud.user.id}/${book.id}.pdf`,
        fileSize: res.fileSize || buf.byteLength,
        cloudUploadedAt: Date.now(),
      });
    }
    clearTransfer(book.id);
    await refreshLibrary();
    toast(`「${book.title}」 PDF를 R2에 올렸어요`, 2400);
    return true;
  } catch (err) {
    clearTransfer(book.id);
    state.uploadErrors.set(book.id, err && err.message ? err.message : 'upload failed');
    renderLibrary();
    console.warn('upload failed', err);
    if (err && err.code === 'unauthorized') handleUnauthorized();
    toast('R2 업로드를 마치지 못했어요: ' + (err && err.message ? err.message : '나중에 지금 동기화로 다시 시도해요'), 3200);
    return false;
  }
}

async function downloadBookPdf(book) {
  setTransfer(book.id, { kind: 'download', ratio: 0 });
  try {
    const buf = await downloadPdf(state.cloud, book.id, (ratio) => setTransfer(book.id, { kind: 'download', ratio }));
    await db.putFile(book.id, buf);
    const patch = { hasFile: true, cloudOnly: false, size: buf.byteLength, r2Key: book.r2Key || '', fileSize: book.fileSize || buf.byteLength };
    if (!book.cover) {
      try {
        const doc = await pdfjsLib.getDocument({ data: new Uint8Array(buf.slice(0)), ...PDF_OPTIONS }).promise;
        const cover = await renderCover(doc);
        try { doc.destroy(); } catch (_) { /* noop */ }
        if (cover) patch.cover = cover;
      } catch (_) { /* 표지는 없어도 열림 */ }
    }
    const fresh = await db.getBook(book.id);
    if (fresh) await db.putBook({ ...fresh, ...patch });
    await refreshLibrary();
    return buf;
  } finally {
    clearTransfer(book.id);
  }
}

// ── 동기화 흐름 ────────────────────────────
async function cloudSyncNow({ auto = false } = {}) {
  if (!isLoggedIn(state.cloud)) {
    if (!auto) toast('먼저 클라우드에 로그인해 주세요');
    return;
  }
  if (state.cloudBusy) return;
  state.cloudBusy = true;
  setSyncButtonsBusy(true);
  try {
    if (state.view === 'reader' && state.book) await saveProgressNow();
    setCloudProgress('책·하이라이트 동기화 중…', null);
    const info = await runSync(state.cloud);
    if (state.view === 'reader' && state.book) {
      state.highlights = await db.getHighlightsForBook(state.book.id);
      const freshBook = await db.getBook(state.book.id);
      if (freshBook) state.book = { ...state.book, ...freshBook };
      renderHighlights();
      updateReaderChrome();
      renderDrawerList();
    }
    await refreshLibrary();
    updateCloudStatusLine();

    // 아직 R2에 없는 내 PDF 원본 올리기
    const candidates = state.books.filter((b) => !b.deleted && b.hasFile !== false && !b.r2Key);
    let uploaded = 0;
    for (const b of candidates) {
      const fresh = await db.getBook(b.id);
      if (!fresh || fresh.deleted || fresh.r2Key || fresh.hasFile === false) continue;
      const file = await db.getFile(fresh.id).catch(() => null);
      if (!file) continue;
      setCloudProgress(`PDF를 R2에 올리는 중 · ${fresh.title}`, 0);
      const ok = await uploadBookPdf(fresh);
      if (ok) uploaded++;
    }
    await refreshLibrary();
    updateCloudStatusLine();
    if (!auto) {
      toast(uploaded
        ? `동기화를 마쳤어요 (PDF ${uploaded}개 R2 업로드)`
        : `동기화를 마쳤어요 (책 ${info.books}권, 하이라이트 ${info.highlights}개)`, 2600);
    }
  } catch (err) {
    console.warn('cloud sync failed', err);
    if (err && err.code === 'unauthorized') handleUnauthorized();
    else {
      updateCloudStatusLine(err.message || '동기화하지 못했어요', 'err');
      toast(err.message || '동기화하지 못했어요', 3000);
    }
  } finally {
    state.cloudBusy = false;
    setSyncButtonsBusy(false);
    setCloudProgress(null);
  }
}

// 읽은 쪽·하이라이트가 바뀌면 로그인 상태에서만 조용히 메타를 올려 둔다
function scheduleCloudPush() {
  if (!isLoggedIn(state.cloud)) return;
  clearTimeout(cloudPushTimer);
  cloudPushTimer = setTimeout(() => { backgroundPush(); }, 2500);
}

async function backgroundPush() {
  if (!isLoggedIn(state.cloud) || state.cloudBusy) return;
  try {
    await runSync(state.cloud);
    updateCloudStatusLine();
    if (state.view === 'reader' && state.book) {
      state.highlights = await db.getHighlightsForBook(state.book.id);
      renderHighlights();
      updateReaderChrome();
      renderDrawerList();
    }
  } catch (err) {
    if (err && err.code === 'unauthorized') handleUnauthorized();
  }
}

// 새 PDF를 담았을 때: 메타를 D1로 보내고 PDF 원본을 R2에 백그라운드 업로드
async function backgroundPushAndUpload() {
  if (!isLoggedIn(state.cloud)) return;
  if (state.cloudBusy) { scheduleCloudPush(); return; }
  state.cloudBusy = true;
  setSyncButtonsBusy(true);
  try {
    setCloudProgress('책·하이라이트 동기화 중…', null);
    await runSync(state.cloud);
    updateCloudStatusLine();
    const books = await db.getAllBooks();
    for (const b of books) {
      const fresh = await db.getBook(b.id);
      if (!fresh || fresh.deleted || fresh.hasFile === false || fresh.r2Key) continue;
      const file = await db.getFile(fresh.id).catch(() => null);
      if (!file) continue;
      setCloudProgress(`PDF를 R2에 올리는 중 · ${fresh.title}`, 0);
      await uploadBookPdf(fresh);
    }
    await refreshLibrary();
    updateCloudStatusLine();
  } catch (err) {
    console.warn('background cloud sync failed', err);
    if (err && err.code === 'unauthorized') handleUnauthorized();
  } finally {
    state.cloudBusy = false;
    setSyncButtonsBusy(false);
    setCloudProgress(null);
  }
}

// ── 힌트 ─────────────────────────────────
function showHint() {
  let seen = false;
  try { seen = localStorage.getItem(HINT_KEY) === '1'; } catch (_) { /* noop */ }
  els.readerHint.classList.remove('hide');
  clearTimeout(hintTimer);
  if (!seen) {
    try { localStorage.setItem(HINT_KEY, '1'); } catch (_) { /* noop */ }
    hintTimer = setTimeout(hideHint, 6000);
  } else {
    hintTimer = setTimeout(hideHint, 2600);
  }
}
function hideHint() {
  clearTimeout(hintTimer);
  els.readerHint.classList.add('hide');
}

// ── 이벤트 연결 ───────────────────────────
function cacheEls() {
  const ids = [
    'libraryView', 'readerView', 'bookGrid', 'emptyState', 'libCount', 'fileInput', 'importFile',
    'dropOverlay', 'toast', 'btnAdd', 'btnAddEmpty', 'btnTheme', 'btnFont', 'btnSync',
    'readerTitle', 'btnBack', 'btnPrev', 'btnNext', 'pageInput', 'pageTotal', 'btnZoomOut',
    'btnZoomIn', 'zoomLabel', 'btnFit', 'btnDrawer', 'hlCount', 'btnFontReader', 'stage', 'pageFrame',
    'pdfCanvas', 'textLayer', 'hlLayer', 'stageNote', 'readerHint',
    'selToolbar', 'btnHlQuick', 'btnHlNote', 'notePop', 'notePopQuote', 'notePopText',
    'notePopCancel', 'notePopSave', 'hlPop', 'hlPopQuote', 'hlPopShades', 'hlPopNote',
    'hlPopDelete', 'hlPopClose', 'hlPopSave',
    'drawerBackdrop', 'drawer', 'drawerSub', 'btnDrawerClose', 'btnCopyMd', 'btnExport',
    'btnImport', 'hlList', 'modalBackdrop', 'fontModal', 'fontOptions', 'themeOptions',
    'syncModal', 'syncStatus', 'syncProgress', 'syncProgressLabel', 'syncProgressPct', 'syncProgressBar',
    'cloudUrl', 'cloudAuth', 'cloudAuthTabs', 'cloudAuthForm', 'cloudEmail', 'cloudPassword', 'cloudPwHint',
    'btnCloudAuthSubmit', 'btnCloudUrlSave', 'btnCloudTest', 'cloudAccount', 'cloudAccountEmail', 'btnCloudLogout',
    'btnSyncNow', 'cloudDot',
  ];
  for (const id of ids) els[id] = $(id);
}

function isTyping() {
  const a = document.activeElement;
  if (!a) return false;
  const tag = a.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || a.isContentEditable;
}

function bindEvents() {
  // 서재
  els.btnAdd.addEventListener('click', () => { state.attachToBook = null; els.fileInput.click(); });
  els.btnAddEmpty.addEventListener('click', () => { state.attachToBook = null; els.fileInput.click(); });
  els.fileInput.addEventListener('change', async () => {
    const files = Array.from(els.fileInput.files || []);
    const attachTo = state.attachToBook;
    state.attachToBook = null;
    els.fileInput.value = '';
    if (files.length) await handleFiles(files, attachTo);
  });

  els.bookGrid.addEventListener('click', (e) => {
    const menuBtn = e.target.closest('.card-menu-btn');
    if (menuBtn) { e.stopPropagation(); openCardMenu(menuBtn, menuBtn.dataset.menu); return; }
    if (e.target.closest('.card-menu')) return;
    if (e.target.closest('.rename-input')) return;
    const card = e.target.closest('.book-card');
    if (!card) return;
    const id = card.dataset.id;
    const book = state.books.find((b) => b.id === id);
    if (!book) return;
    if (book.hasFile === false && !(book.r2Key && isLoggedIn(state.cloud))) pickFileForBook(id);
    else openBook(id);
  });
  els.bookGrid.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest('.card-menu-btn, .card-menu, .rename-input')) return;
    const card = e.target.closest('.book-card');
    if (!card) return;
    e.preventDefault();
    const book = state.books.find((b) => b.id === card.dataset.id);
    if (!book) return;
    if (book.hasFile === false && !(book.r2Key && isLoggedIn(state.cloud))) pickFileForBook(book.id);
    else openBook(book.id);
  });

  // 테마·글꼴·동기화 모달
  els.btnTheme.addEventListener('click', () => {
    const next = effectiveTheme() === 'dark' ? 'light' : 'dark';
    setPrefs({ theme: next });
  });
  els.btnFont.addEventListener('click', () => openModal('fontModal'));
  els.btnFontReader.addEventListener('click', () => openModal('fontModal'));
  els.btnSync.addEventListener('click', () => openModal('syncModal'));
  els.modalBackdrop.addEventListener('click', closeModal);
  document.querySelectorAll('[data-close-modal]').forEach((b) => b.addEventListener('click', closeModal));
  els.fontOptions.addEventListener('click', (e) => {
    const card = e.target.closest('[data-font]');
    if (card) setPrefs({ font: card.dataset.font });
  });
  els.themeOptions.addEventListener('click', (e) => {
    const b = e.target.closest('[data-theme]');
    if (b) setPrefs({ theme: b.dataset.theme });
  });
  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => { if (state.prefs.theme === 'auto') applyPrefs(); };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
  }

  // 클라우드 로그인 / 동기화
  els.btnCloudUrlSave.addEventListener('click', onCloudUrlSave);
  els.btnCloudTest.addEventListener('click', onCloudTest);
  els.cloudAuthTabs.addEventListener('click', onCloudAuthTab);
  els.cloudAuthForm.addEventListener('submit', onCloudAuthSubmit);
  els.btnCloudLogout.addEventListener('click', onCloudLogout);
  els.btnSyncNow.addEventListener('click', () => cloudSyncNow());

  // 리더 상단
  els.btnBack.addEventListener('click', closeReader);
  els.btnPrev.addEventListener('click', () => goToPage(state.page - 1));
  els.btnNext.addEventListener('click', () => goToPage(state.page + 1));
  els.pageInput.addEventListener('focus', () => els.pageInput.select());
  els.pageInput.addEventListener('change', () => {
    const v = parseInt(els.pageInput.value, 10);
    if (!Number.isFinite(v) || v === state.page) { els.pageInput.value = String(state.page); return; }
    goToPage(v);
  });
  els.pageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); els.pageInput.blur(); }
  });
  els.btnZoomOut.addEventListener('click', () => setZoom(state.zoom - 0.1));
  els.btnZoomIn.addEventListener('click', () => setZoom(state.zoom + 0.1));
  els.btnFit.addEventListener('click', () => setZoom(1));
  els.btnDrawer.addEventListener('click', () => { if (state.drawerOpen) closeDrawer(); else openDrawer(); });

  // 선택 툴바
  els.selToolbar.addEventListener('pointerdown', () => {
    state.toolbarTouching = true;
    setTimeout(() => { state.toolbarTouching = false; }, 500);
  });
  els.selToolbar.addEventListener('mousedown', (e) => e.preventDefault());
  els.selToolbar.addEventListener('click', (e) => {
    setTimeout(() => { state.toolbarTouching = false; }, 40);
    const dot = e.target.closest('.dot');
    if (dot) { state.shade = dot.dataset.shade; updateShadeDots(); return; }
    if (e.target.closest('#btnHlQuick')) { addHighlight({ note: '' }); return; }
    if (e.target.closest('#btnHlNote')) { openNotePop(); return; }
  });

  // 새 하이라이트 메모 팝오버
  els.notePopCancel.addEventListener('click', closeNotePop);
  els.notePopSave.addEventListener('click', async () => {
    const note = els.notePopText.value;
    els.notePop.hidden = true;
    if (!state.pendingSel) return;
    await addHighlight({ note });
  });
  els.notePopText.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); els.notePopSave.click(); }
  });

  // 기존 하이라이트 팝오버
  els.hlPopShades.addEventListener('click', (e) => {
    const dot = e.target.closest('.dot');
    if (!dot) return;
    state.popShade = dot.dataset.shade;
    updateShadeDots();
  });
  els.hlPopSave.addEventListener('click', saveHlPopover);
  els.hlPopDelete.addEventListener('click', () => { if (state.editingId) deleteHighlight(state.editingId); });
  els.hlPopClose.addEventListener('click', closeHlPopover);

  // 스테이지 클릭 → 하이라이트 히트 테스트
  els.stage.addEventListener('click', (e) => {
    if (e.target.closest('.float-bar, .pop, .selToolbar')) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    if (anyModalOpen() || state.drawerOpen) return;
    const fr = els.pageFrame.getBoundingClientRect();
    if (!fr.width) return;
    const x = (e.clientX - fr.left) / fr.width;
    const y = (e.clientY - fr.top) / fr.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) { closeHlPopover(); return; }
    const hit = state.highlights
      .filter((h) => !h.deleted && h.page === state.page)
      .find((h) => (h.rects || []).some((r) => x >= r.x - 0.005 && x <= r.x + r.w + 0.005 && y >= r.y - 0.005 && y <= r.y + r.h + 0.005));
    if (hit) openHlPopover(hit, e.clientX, e.clientY);
    else closeHlPopover();
  });

  // 선택 변화 감지
  document.addEventListener('selectionchange', () => queueSelectionCheck(140));
  document.addEventListener('mouseup', (e) => {
    if (e.target.closest && e.target.closest('#selToolbar, .pop')) return;
    queueSelectionCheck(30);
  });
  document.addEventListener('touchend', (e) => {
    if (e.target.closest && e.target.closest('#selToolbar, .pop')) return;
    queueSelectionCheck(280);
  });

  // 드로어
  els.btnDrawerClose.addEventListener('click', closeDrawer);
  els.drawerBackdrop.addEventListener('click', closeDrawer);
  els.btnCopyMd.addEventListener('click', copyMarkdown);
  els.btnExport.addEventListener('click', exportJson);
  els.btnImport.addEventListener('click', () => els.importFile.click());
  els.importFile.addEventListener('change', async () => {
    const f = els.importFile.files && els.importFile.files[0];
    els.importFile.value = '';
    if (!f) return;
    try { await importJsonFile(f); } catch (err) { toast(err.message || '가져오지 못했어요'); }
  });
  els.hlList.addEventListener('click', async (e) => {
    const jump = e.target.closest('[data-jump]');
    if (jump) { jumpToHighlight(jump.dataset.jump); return; }
    const del = e.target.closest('[data-del]');
    if (del) { deleteHighlight(del.dataset.del); return; }
    const edit = e.target.closest('[data-editnote]');
    if (edit) {
      state.editingNoteId = edit.dataset.editnote;
      renderDrawerList();
      const ta = els.hlList.querySelector('[data-note-input]');
      if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
      return;
    }
    const cancel = e.target.closest('[data-cancelnote]');
    if (cancel) { state.editingNoteId = null; renderDrawerList(); return; }
    const save = e.target.closest('[data-savenote]');
    if (save) {
      const id = save.dataset.savenote;
      const ta = els.hlList.querySelector('[data-note-input]');
      const h = state.highlights.find((x) => x.id === id);
      if (h) {
        const next = { ...h, note: ta ? ta.value.trim() : h.note, updatedAt: Date.now() };
        await db.putHighlight(next);
        state.highlights = state.highlights.map((x) => (x.id === id ? next : x));
        state.editingNoteId = null;
        renderHighlights();
        renderDrawerList();
        toast('메모를 저장했어요');
        scheduleCloudPush();
      }
    }
  });

  // 키보드
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (anyModalOpen()) { closeModal(); return; }
      if (state.drawerOpen) { closeDrawer(); return; }
      if (!els.notePop.hidden) { closeNotePop(); return; }
      if (!els.hlPop.hidden) { closeHlPopover(); return; }
      closeCardMenus();
      if (!els.selToolbar.hidden) { hideToolbar(); clearSelection(); }
      return;
    }
    if (isTyping() || anyModalOpen()) return;
    if (state.view === 'reader' && state.pdfDoc) {
      if (!els.hlPop.hidden || !els.notePop.hidden) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); goToPage(state.page - 1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); goToPage(state.page + 1); }
      else if (e.key === '+' || e.key === '=') { e.preventDefault(); setZoom(state.zoom + 0.1); }
      else if (e.key === '-' || e.key === '_') { e.preventDefault(); setZoom(state.zoom - 0.1); }
      else if (e.key === '0') { e.preventDefault(); setZoom(1); }
    }
  });

  // 바깥 클릭 정리
  document.addEventListener('pointerdown', (e) => {
    const t = e.target;
    const closest = (sel) => !!(t && t.closest && t.closest(sel));
    if (!closest('.card-menu, .card-menu-btn')) closeCardMenus();
    // 스테이지 안에서 다른 하이라이트를 누른 경우는 click 핸들러가 다시 열어 준다
    if (!els.hlPop.hidden && !(closest('#hlPop') || closest('#stage'))) closeHlPopover();
    // 메모 팝오버 바깥을 누르면 닫음
    if (!els.notePop.hidden && !(closest('#notePop') || closest('#selToolbar'))) closeNotePop();
  }, true);

  // 파일 드래그 앤 드롭
  let dragDepth = 0;
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    els.dropOverlay.hidden = false;
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.dropOverlay.hidden = true;
  });
  window.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    els.dropOverlay.hidden = true;
    const files = e.dataTransfer.files;
    if (files && files.length) {
      if (state.view === 'reader') await closeReader();
      await handleFiles(files);
    }
  });

  // 창 크기 변경
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (state.view !== 'reader' || !state.pdfDoc) return;
      renderPage(state.page);
    }, 180);
  });
  window.addEventListener('orientationchange', () => {
    setTimeout(() => { if (state.view === 'reader' && state.pdfDoc) renderPage(state.page); }, 300);
  });

  window.addEventListener('hashchange', route);
  window.addEventListener('beforeunload', () => { /* 진행 중 저장은 debounce로 이미 처리 */ });
}

// ── 시작 ─────────────────────────────────
async function init() {
  cacheEls();
  state.prefs = loadPrefs();
  applyPrefs();
  state.cloud = loadCloudConfig();
  updateCloudUI();
  updateShadeDots();
  bindEvents();
  if (isLoggedIn(state.cloud)) verifyCloudSession();
  await refreshLibrary();
  await route();
}

init().catch((err) => {
  console.error('init failed', err);
});
