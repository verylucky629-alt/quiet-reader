// 로컬 검증용 가짜 D1 / R2 바인딩.
// D1 은 node:sqlite 로 진짜 SQL(ON CONFLICT ... WHERE, UNIQUE 등)을 그대로 실행하고,
// R2 는 메모리에 바이트를 보관한다. workers/src/index.js 를 수정 없이 그대로 돌린다.

import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

export function loadSchema() {
  return readFileSync(join(here, '..', 'workers', 'schema.sql'), 'utf8');
}

class MockStatement {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...params) {
    // undefined 는 SQLite 바인딩에서 오류가 나므로 null 로
    return new MockStatement(this.db, this.sql, params.map((p) => (p === undefined ? null : p)));
  }
  _stmt() {
    return this.db.prepare(this.sql);
  }
  // Cloudflare D1 의 ?1..?N 자리표시자는 node:sqlite 에서 이름 있는 파라미터로 취급되므로
  // { "1": 값, "2": 값 } 형태로 바꿔 바인딩한다. (?NNN 이 없는 SQL 은 위치 바인딩 그대로)
  _args() {
    const nums = [...this.sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1]));
    if (!nums.length) return this.params;
    const obj = {};
    for (const n of new Set(nums)) obj[String(n)] = this.params[n - 1] === undefined ? null : this.params[n - 1];
    return [obj];
  }
  async all() {
    const rows = this._stmt().all(...this._args()).map((r) => ({ ...r }));
    return { results: rows, success: true, meta: { changes: 0 } };
  }
  async first(col) {
    const row = this._stmt().get(...this._args());
    if (!row) return null;
    if (col) return row[col];
    return { ...row };
  }
  async run() {
    const info = this._stmt().run(...this._args());
    return { success: true, results: [], meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }
}

export class MockD1 {
  constructor() {
    this.db = new DatabaseSync(':memory:');
  }
  prepare(sql) {
    return new MockStatement(this.db, sql);
  }
  async batch(statements) {
    const out = [];
    for (const st of statements) out.push(await st.run());
    return out;
  }
  exec(sql) {
    this.db.exec(sql);
  }
}

export class MockR2 {
  constructor() {
    this.store = new Map();
    this.seq = 0;
  }
  async put(key, value, opts = {}) {
    let buf;
    if (value instanceof Uint8Array) buf = Buffer.from(value);
    else if (value instanceof ArrayBuffer) buf = Buffer.from(new Uint8Array(value));
    else if (typeof value === 'string') buf = Buffer.from(value);
    else buf = Buffer.from(await new Response(value).arrayBuffer());
    const etag = `mock-${++this.seq}-${buf.length.toString(16)}`;
    this.store.set(key, {
      body: buf,
      size: buf.length,
      etag,
      httpMetadata: opts.httpMetadata || {},
      customMetadata: opts.customMetadata || {},
      uploaded: new Date().toISOString(),
    });
    return { key, size: buf.length, etag };
  }
  async get(key) {
    const o = this.store.get(key);
    if (!o) return null;
    return {
      key,
      size: o.size,
      etag: o.etag,
      httpMetadata: o.httpMetadata,
      customMetadata: o.customMetadata,
      uploaded: o.uploaded,
      body: new Response(o.body).body,
      arrayBuffer: async () => o.body.buffer.slice(o.body.byteOffset, o.body.byteOffset + o.body.byteLength),
      text: async () => o.body.toString('utf8'),
    };
  }
  async head(key) {
    const o = this.store.get(key);
    if (!o) return null;
    return { key, size: o.size, etag: o.etag, httpMetadata: o.httpMetadata, customMetadata: o.customMetadata };
  }
  async delete(key) {
    this.store.delete(key);
  }
  list() {
    return [...this.store.keys()];
  }
}

export function createEnv() {
  const db = new MockD1();
  db.exec(loadSchema());
  const bucket = new MockR2();
  return { DB: db, BOOKS_BUCKET: bucket, _bucket: bucket, _db: db };
}
