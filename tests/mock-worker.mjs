// 로컬 목(mock) Worker HTTP 서버.
// workers/src/index.js 의 fetch 핸들러를 가짜 D1·R2 바인딩과 함께 그대로 실행한다.
//   node tests/mock-worker.mjs [port]      (기본 8787)
// 테스트용 관리 엔드포인트:
//   GET  /__mock/state   → { buckets: [키...], books: n, users: n, sessions: n }
//   POST /__mock/reset   → 저장소와 D1 비우기 (테스트 사이 초기화)

import http from 'node:http';
import worker from '../workers/src/index.js';
import { createEnv } from './mock-env.mjs';

const port = Number(process.argv[2] || process.env.MOCK_PORT || 8787);
let env = createEnv();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);

    if (url.pathname === '/__mock/state' && req.method === 'GET') {
      const count = (table) => env.DB.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
      const counts = {
        users: count('users'),
        sessions: count('sessions'),
        books: count('books'),
        highlights: count('highlights'),
      };
      const body = JSON.stringify({ ok: true, buckets: env._bucket.list(), counts, r2: env._bucket.list().map((k) => ({ key: k, size: env._bucket.store.get(k).size })) });
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(body);
      return;
    }
    if (url.pathname === '/__mock/reset' && req.method === 'POST') {
      env = createEnv();
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      headers.set(k, Array.isArray(v) ? v.join(',') : v);
    }
    const hasBody = !['GET', 'HEAD'].includes(req.method);
    const request = new Request(url.toString(), {
      method: req.method,
      headers,
      body: hasBody ? body : undefined,
    });
    const response = await worker.fetch(request, env);
    const outHeaders = {};
    for (const [k, v] of response.headers.entries()) outHeaders[k] = v;
    res.writeHead(response.status, outHeaders);
    if (response.body) {
      const ab = Buffer.from(await response.arrayBuffer());
      res.end(ab);
    } else {
      res.end();
    }
  } catch (err) {
    console.error('mock-server error', err);
    res.writeHead(500, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify({ ok: false, error: 'mock_server_error', message: String(err && err.message) }));
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`mock quiet-reader-sync worker on http://127.0.0.1:${port}`);
});
