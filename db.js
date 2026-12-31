// 조용한 책장 · IndexedDB 저장소
// books      : 책 메타데이터 (제목, 쪽수, 마지막으로 읽은 쪽, 표지)
// files      : PDF 원본 바이너리 (ArrayBuffer) — 책 id로 연결
// highlights : 회색 하이라이트와 메모 (페이지, 정규화 좌표, 본문)

const DB_NAME = 'quiet-reader';
const DB_VERSION = 1;

let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('books')) {
          db.createObjectStore('books', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('files')) {
          db.createObjectStore('files', { keyPath: 'bookId' });
        }
        if (!db.objectStoreNames.contains('highlights')) {
          const store = db.createObjectStore('highlights', { keyPath: 'id' });
          store.createIndex('by_book', 'bookId');
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('다른 탭에서 저장소를 쓰고 있어요. 그 탭을 닫고 다시 시도해 주세요.'));
    });
  }
  return dbPromise;
}

function requestToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore(name, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, mode);
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('저장이 취소됐어요.'));
    try {
      result = fn(tx.objectStore(name));
    } catch (err) {
      try { tx.abort(); } catch (_) { /* noop */ }
      reject(err);
    }
  });
}

// ── books ─────────────────────────────────
export async function getAllBooks() {
  const rows = await withStore('books', 'readonly', (store) => requestToPromise(store.getAll()));
  return rows || [];
}
export async function getBook(id) {
  return withStore('books', 'readonly', (store) => requestToPromise(store.get(id)));
}
export async function putBook(book) {
  await withStore('books', 'readwrite', (store) => { store.put(book); });
  return book;
}
export async function putBooks(books) {
  if (!books.length) return;
  await withStore('books', 'readwrite', (store) => { for (const b of books) store.put(b); });
}

// ── files ─────────────────────────────────
export async function getFile(bookId) {
  const row = await withStore('files', 'readonly', (store) => requestToPromise(store.get(bookId)));
  return row ? row.data : null;
}
export async function putFile(bookId, data) {
  await withStore('files', 'readwrite', (store) => { store.put({ bookId, data }); });
}
export async function deleteFile(bookId) {
  await withStore('files', 'readwrite', (store) => { store.delete(bookId); });
}

// ── highlights ────────────────────────────
export async function getHighlightsForBook(bookId, includeDeleted = false) {
  const db = await openDb();
  const rows = await new Promise((resolve, reject) => {
    const tx = db.transaction('highlights', 'readonly');
    const req = tx.objectStore('highlights').index('by_book').getAll(bookId);
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
  return includeDeleted ? rows : rows.filter((h) => !h.deleted);
}
export async function getAllHighlights(includeDeleted = true) {
  const rows = await withStore('highlights', 'readonly', (store) => requestToPromise(store.getAll()));
  const all = rows || [];
  return includeDeleted ? all : all.filter((h) => !h.deleted);
}
export async function getHighlight(id) {
  return withStore('highlights', 'readonly', (store) => requestToPromise(store.get(id)));
}
export async function putHighlight(h) {
  await withStore('highlights', 'readwrite', (store) => { store.put(h); });
  return h;
}
export async function putHighlights(list) {
  if (!list.length) return;
  await withStore('highlights', 'readwrite', (store) => { for (const h of list) store.put(h); });
}
export async function deleteHighlightsForBook(bookId) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('highlights', 'readwrite');
    const index = tx.objectStore('highlights').index('by_book');
    const req = index.openCursor(bookId);
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) { cursor.delete(); cursor.continue(); }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
