// Worker API 계약 테스트 (가짜 D1=node:sqlite, 가짜 R2=메모리)
//   PATH=/workspace/work/tools/node/bin:$PATH node --test tests/worker-api.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/src/index.js';
import { createEnv } from './mock-env.mjs';

const BASE = 'https://mock.quiet-reader.test';

function call(env, path, { method = 'GET', token = '', body = null, headers = {}, rawBody = null } = {}) {
  const h = new Headers(headers);
  if (token) h.set('authorization', 'Bearer ' + token);
  let payload = rawBody;
  if (body !== null) {
    h.set('content-type', 'application/json');
    payload = JSON.stringify(body);
  }
  const req = new Request(BASE + path, { method, headers: h, body: payload });
  return worker.fetch(req, env);
}

async function readJson(res) {
  return res.json();
}

async function signup(env, email, password = 'spinoza-1234') {
  const res = await call(env, '/auth/signup', { method: 'POST', body: { email, password } });
  const data = await readJson(res);
  return { res, data, token: data.token, user: data.user };
}

test('health: 서비스 정보와 R2/D1 바인딩 여부', async () => {
  const env = createEnv();
  const res = await call(env, '/health');
  assert.equal(res.status, 200);
  const data = await readJson(res);
  assert.equal(data.ok, true);
  assert.equal(data.service, 'quiet-reader-sync');
  assert.equal(data.accounts, true);
  assert.equal(data.r2, true);
  assert.equal(data.d1, true);
});

test('signup: 검증, 중복, 해시·솔트 저장, 세션 해시 저장', async () => {
  const env = createEnv();
  let res = await call(env, '/auth/signup', { method: 'POST', body: { email: 'nope', password: 'spinoza-1234' } });
  assert.equal(res.status, 400);
  assert.equal((await readJson(res)).error, 'invalid_email');

  res = await call(env, '/auth/signup', { method: 'POST', body: { email: 'a@b.co', password: 'short' } });
  assert.equal(res.status, 400);
  assert.equal((await readJson(res)).error, 'weak_password');

  const { res: okRes, data, token } = await signup(env, '  Reader@Example.COM ', 'spinoza-1234');
  assert.equal(okRes.status, 201);
  assert.equal(data.ok, true);
  assert.equal(data.user.email, 'reader@example.com');
  assert.ok(token && token.length >= 40);
  assert.ok(data.expiresAt > Date.now() + 30 * 24 * 3600 * 1000);

  // DB 에는 비밀번호 원문도, 토큰 원문도 없다
  const row = env.DB.db.prepare('SELECT password_hash, password_salt FROM users WHERE email = ?').get('reader@example.com');
  assert.ok(row.password_hash && !row.password_hash.includes('spinoza'));
  assert.ok(row.password_salt && row.password_salt.length >= 16);
  const sess = env.DB.db.prepare('SELECT token_hash FROM sessions').all();
  assert.equal(sess.length, 1);
  assert.notEqual(sess[0].token_hash, token);
  assert.match(sess[0].token_hash, /^[0-9a-f]{64}$/);

  res = await call(env, '/auth/signup', { method: 'POST', body: { email: 'reader@example.com', password: 'another-pass-1' } });
  assert.equal(res.status, 409);
  assert.equal((await readJson(res)).error, 'email_taken');
});

test('login / me / logout: 비밀번호 확인과 세션 수명', async () => {
  const env = createEnv();
  await signup(env, 'reader@example.com', 'spinoza-1234');

  let res = await call(env, '/auth/login', { method: 'POST', body: { email: 'reader@example.com', password: 'wrong-password' } });
  assert.equal(res.status, 401);
  assert.equal((await readJson(res)).error, 'invalid_credentials');

  res = await call(env, '/auth/login', { method: 'POST', body: { email: 'READER@example.com', password: 'spinoza-1234' } });
  assert.equal(res.status, 200);
  const login = await readJson(res);
  assert.ok(login.token);
  assert.equal(login.user.email, 'reader@example.com');

  res = await call(env, '/auth/me', { token: login.token });
  assert.equal(res.status, 200);
  assert.equal((await readJson(res)).user.id, login.user.id);

  res = await call(env, '/auth/me');
  assert.equal(res.status, 401);
  res = await call(env, '/auth/me', { token: 'not-a-real-token-xxxxxxxxxxxxxxxxxxxx' });
  assert.equal(res.status, 401);

  res = await call(env, '/auth/logout', { method: 'POST', token: login.token });
  assert.equal(res.status, 200);
  res = await call(env, '/auth/me', { token: login.token });
  assert.equal(res.status, 401);
});

test('sync: 인증 필수, last-write-wins, 계정 간 격리', async () => {
  const env = createEnv();
  const a = await signup(env, 'a@example.com');
  const b = await signup(env, 'b@example.com');

  let res = await call(env, '/sync', { method: 'POST', body: { books: [], highlights: [] } });
  assert.equal(res.status, 401);

  const bookA = {
    id: 'book-a-1', title: '비참한 날엔 스피노자', author: '발타자르 토마스',
    cover: 'data:image/jpeg;base64,AAAA', pageCount: 159, lastPage: 2,
    createdAt: 1000, updatedAt: 2000, deleted: 0,
  };
  const hlA = {
    id: 'hl-a-1', bookId: 'book-a-1', page: 2, color: 'grey2', text: '자연은 신이다', note: '첫 메모',
    rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.02, extra: 'dropme' }], createdAt: 2100, updatedAt: 2200, deleted: 0,
  };

  res = await call(env, '/sync', { method: 'POST', token: a.token, body: { books: [bookA], highlights: [hlA] } });
  assert.equal(res.status, 200);
  let data = await readJson(res);
  assert.equal(data.books.length, 1);
  assert.equal(data.books[0].title, '비참한 날엔 스피노자');
  assert.equal(data.books[0].lastPage, 2);
  assert.equal(data.books[0].cover, bookA.cover);
  assert.equal(data.books[0].r2Key, '');
  assert.equal(data.highlights.length, 1);
  assert.equal(data.highlights[0].color, 'grey2');
  assert.equal(data.highlights[0].note, '첫 메모');
  assert.deepEqual(data.highlights[0].rects, [{ x: 0.1, y: 0.2, w: 0.3, h: 0.02 }]);
  // DB 컬럼 이름 확인 (rects_json)
  const dbHl = env.DB.db.prepare('SELECT rects_json, user_id FROM highlights WHERE id = ?').get('hl-a-1');
  assert.equal(dbHl.user_id, a.user.id);
  assert.deepEqual(JSON.parse(dbHl.rects_json), [{ x: 0.1, y: 0.2, w: 0.3, h: 0.02 }]);

  // 오래된 updatedAt 은 무시
  res = await call(env, '/sync', { method: 'POST', token: a.token, body: {
    books: [{ ...bookA, title: '옛 제목', lastPage: 1, updatedAt: 1500 }],
    highlights: [{ ...hlA, note: '옛 메모', updatedAt: 1000 }],
  } });
  data = await readJson(res);
  assert.equal(data.books[0].title, '비참한 날엔 스피노자');
  assert.equal(data.books[0].lastPage, 2);
  assert.equal(data.highlights[0].note, '첫 메모');

  // 더 새로운 updatedAt 은 반영
  res = await call(env, '/sync', { method: 'POST', token: a.token, body: {
    books: [{ ...bookA, lastPage: 5, updatedAt: 3000 }],
    highlights: [{ ...hlA, note: '고친 메모', updatedAt: 3200 }],
  } });
  data = await readJson(res);
  assert.equal(data.books[0].lastPage, 5);
  assert.equal(data.highlights[0].note, '고친 메모');

  // B 는 아무것도 보지 못한다
  res = await call(env, '/sync', { method: 'POST', token: b.token, body: { books: [], highlights: [] } });
  data = await readJson(res);
  assert.equal(data.books.length, 0);
  assert.equal(data.highlights.length, 0);

  // B 가 같은 id 로 써도 A 데이터는 그대로
  res = await call(env, '/sync', { method: 'POST', token: b.token, body: {
    books: [{ ...bookA, title: 'B의 책', updatedAt: 9000 }],
    highlights: [{ ...hlA, note: 'B 메모', updatedAt: 9000 }],
  } });
  data = await readJson(res);
  assert.equal(data.books[0].title, 'B의 책');
  assert.equal(data.highlights[0].note, 'B 메모');

  res = await call(env, '/sync', { method: 'GET', token: a.token });
  data = await readJson(res);
  assert.equal(data.books.length, 1);
  assert.equal(data.books[0].title, '비참한 날엔 스피노자');
  assert.equal(data.highlights[0].note, '고친 메모');
});

test('R2 PDF: 업로드·조회·권한·검증·삭제', async () => {
  const env = createEnv();
  const a = await signup(env, 'a@example.com');
  const b = await signup(env, 'b@example.com');

  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'latin1');
  const book = { id: 'book-pdf-1', title: '스피노자', pageCount: 159, lastPage: 2, createdAt: 1, updatedAt: 2, deleted: 0 };

  // 책 메타가 아직 없으면 404 book_not_found
  let res = await call(env, '/books/book-pdf-1/pdf', { method: 'PUT', token: a.token, rawBody: pdfBytes, headers: { 'content-type': 'application/pdf' } });
  assert.equal(res.status, 404);
  assert.equal((await readJson(res)).error, 'book_not_found');

  await call(env, '/sync', { method: 'POST', token: a.token, body: { books: [book], highlights: [] } });

  // 인증 없음 → 401
  res = await call(env, '/books/book-pdf-1/pdf', { method: 'GET' });
  assert.equal(res.status, 401);

  // 타입 검증
  res = await call(env, '/books/book-pdf-1/pdf', { method: 'PUT', token: a.token, rawBody: pdfBytes, headers: { 'content-type': 'text/plain' } });
  assert.equal(res.status, 415);
  assert.equal((await readJson(res)).error, 'unsupported_media_type');

  // 매직 바이트 검증
  res = await call(env, '/books/book-pdf-1/pdf', { method: 'PUT', token: a.token, rawBody: Buffer.from('not a pdf at all'), headers: { 'content-type': 'application/pdf' } });
  assert.equal(res.status, 415);
  assert.equal((await readJson(res)).error, 'not_a_pdf');

  // 크기 선언 검증
  res = await call(env, '/books/book-pdf-1/pdf', { method: 'PUT', token: a.token, rawBody: pdfBytes, headers: { 'content-type': 'application/pdf', 'content-length': String(999 * 1024 * 1024) } });
  assert.equal(res.status, 413);
  assert.equal((await readJson(res)).error, 'pdf_too_large');

  // 정상 업로드 → R2 키는 user_id/book_id.pdf
  res = await call(env, '/books/book-pdf-1/pdf', { method: 'PUT', token: a.token, rawBody: pdfBytes, headers: { 'content-type': 'application/pdf' } });
  assert.equal(res.status, 200);
  const put = await readJson(res);
  assert.equal(put.ok, true);
  assert.equal(put.r2Key, `${a.user.id}/book-pdf-1.pdf`);
  assert.equal(put.fileSize, pdfBytes.length);
  assert.match(put.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(env._bucket.list(), [`${a.user.id}/book-pdf-1.pdf`]);

  // sync 응답에 r2Key / fileSize 가 실린다
  res = await call(env, '/sync', { method: 'POST', token: a.token, body: { books: [], highlights: [] } });
  let data = await readJson(res);
  assert.equal(data.books[0].r2Key, `${a.user.id}/book-pdf-1.pdf`);
  assert.equal(data.books[0].fileSize, pdfBytes.length);

  // 내려받기: 바이트가 정확히 같고 헤더가 맞다
  res = await call(env, '/books/book-pdf-1/pdf', { token: a.token });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.equal(res.headers.get('content-length'), String(pdfBytes.length));
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const got = Buffer.from(await res.arrayBuffer());
  assert.ok(got.equals(pdfBytes));

  // 다른 계정 B 는 조회·업로드·삭제 모두 404 (책이 B 에게는 없음)
  res = await call(env, '/books/book-pdf-1/pdf', { token: b.token });
  assert.equal(res.status, 404);
  assert.equal((await readJson(res)).error, 'book_not_found');
  res = await call(env, '/books/book-pdf-1/pdf', { method: 'DELETE', token: b.token });
  assert.equal(res.status, 404);
  assert.equal(env._bucket.list().length, 1);

  // B 가 자기 책으로 같은 id 를 만든 뒤에도 A 의 R2 키는 A 의 user_id 폴더
  await call(env, '/sync', { method: 'POST', token: b.token, body: { books: [book], highlights: [] } });
  res = await call(env, '/books/book-pdf-1/pdf', { token: b.token });
  assert.equal(res.status, 404); // B 책에는 아직 R2 파일 없음
  assert.equal((await readJson(res)).error, 'pdf_not_found');

  // 삭제 → R2 비고 sync 에서 r2Key 빔
  res = await call(env, '/books/book-pdf-1/pdf', { method: 'DELETE', token: a.token });
  assert.equal(res.status, 200);
  assert.equal((await readJson(res)).removed, true);
  assert.equal(env._bucket.list().length, 0);
  res = await call(env, '/books/book-pdf-1/pdf', { token: a.token });
  assert.equal(res.status, 404);
  res = await call(env, '/sync', { method: 'POST', token: a.token, body: { books: [], highlights: [] } });
  data = await readJson(res);
  assert.equal(data.books[0].r2Key, '');
  assert.equal(data.books[0].fileSize, 0);
});

test('정리: 잘못된 id·경로·CORS preflight', async () => {
  const env = createEnv();
  const a = await signup(env, 'a@example.com');

  let res = await call(env, '/books/..%2F..%2Fetc%2Fpasswd/pdf', { token: a.token });
  assert.equal(res.status, 400);
  assert.equal((await readJson(res)).error, 'invalid_book_id');

  res = await call(env, '/nope', { token: a.token });
  assert.equal(res.status, 404);

  res = await call(env, '/sync', { method: 'PUT', token: a.token });
  assert.equal(res.status, 405);

  res = await call(env, '/sync', { method: 'POST', token: a.token, rawBody: '{bad json', headers: { 'content-type': 'application/json' } });
  assert.equal(res.status, 400);
  assert.equal((await readJson(res)).error, 'invalid_json');

  res = await call(env, '/auth/login', { method: 'OPTIONS' });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.match(res.headers.get('access-control-allow-methods'), /PUT/);
  assert.match(res.headers.get('access-control-allow-methods'), /DELETE/);
});
