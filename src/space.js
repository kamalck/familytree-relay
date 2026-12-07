// The relay's whole logic for ONE family space. It never sees names, dates or pictures: phones encrypt everything
// with a key that stays on the phones, and this code only stores and hands back opaque text and bytes.
//
// It runs inside a Cloudflare Durable Object (worker.js) and, for tests and local tries, on node:sqlite (dev-server.js).
// `sql` is the Durable Object SQL API: sql.exec(query, ...binds).toArray().

export const PROTOCOL = 1;
export const MAX_ENTRY_CHARS = 600_000; // one sealed batch of changes, as text
export const MAX_PUSH_ENTRIES = 20;
export const MAX_PUSH_BODY = 1_300_000;
export const MAX_BLOB_PART = 1_000_000; // a Durable Object row may hold 2 MB; pictures are sent in parts of at most 1 MB
export const MAX_BLOB_PARTS = 8;
export const PULL_BYTES = 900_000;
export const MAX_CHECK_IDS = 400;

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // a 32-byte key as base64url
const ENTRY_RE = /^[A-Za-z0-9_-]+$/;
const BLOB_RE = /^[0-9a-f]{64}$/;

const json = (status, body, extra = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra } });
const fail = (status, error) => json(status, { error });

async function sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function same(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export class SpaceLogic {
  constructor(sql, { maxBytes = 268_435_456 } = {}) {
    this.sql = sql;
    this.maxBytes = maxBytes;
    sql.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS entries (seq INTEGER PRIMARY KEY, d TEXT NOT NULL, at INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS blobs (id TEXT NOT NULL, part INTEGER NOT NULL, parts INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (id, part))');
  }

  q(query, ...binds) {
    return this.sql.exec(query, ...binds).toArray();
  }

  getMeta(k) {
    return this.q('SELECT v FROM meta WHERE k = ?', k)[0]?.v ?? null;
  }

  setMeta(k, v) {
    this.q('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', k, String(v));
  }

  usedBytes() {
    return Number(this.getMeta('bytes') || 0);
  }

  addBytes(n) {
    this.setMeta('bytes', Math.max(0, this.usedBytes() + n));
  }

  /**
   * Handles one request for this space. `rest` is the part of the path after /v1/<space>/ ("pull", "push", "blob/<id>"...).
   * The first signed request that writes claims the space for that key; everything after must carry the same key.
   */
  async handle(request, rest) {
    const url = new URL(request.url);
    const m = request.method;
    const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!TOKEN_RE.test(token)) return fail(401, 'missing_key');
    const stored = this.getMeta('auth');
    const hash = await sha256Hex(token);
    const writes = m !== 'GET';
    if (stored !== null && !same(stored, hash)) return fail(403, 'bad_key');
    if (stored === null && !writes) {
      // Nobody has used this space yet. Reading never claims it.
      if (rest === 'pull') return json(200, { protocol: PROTOCOL, cursor: 0, hasMore: false, entries: [] });
      if (rest.startsWith('blob/')) return fail(404, 'no_such_blob');
      return fail(404, 'not_found');
    }

    if (m === 'GET' && rest === 'pull') return this.pull(url);
    if (m === 'POST' && rest === 'push') return this.push(request, stored, hash);
    if (m === 'POST' && rest === 'blobs/check') return this.checkBlobs(request);
    if (rest.startsWith('blob/')) {
      const id = rest.slice(5);
      if (!BLOB_RE.test(id)) return fail(400, 'bad_blob_id');
      if (m === 'PUT') return this.putBlob(request, url, id, stored, hash);
      if (m === 'GET') return this.getBlob(url, id);
    }
    if (m === 'DELETE' && rest === '') return this.wipe();
    return fail(404, 'not_found');
  }

  claim(stored, hash) {
    if (stored === null) {
      this.setMeta('auth', hash);
      this.setMeta('created', Date.now());
    }
  }

  pull(url) {
    const after = Math.max(0, Number.parseInt(url.searchParams.get('after') || '0', 10) || 0);
    const limit = Math.min(500, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '200', 10) || 200));
    const rows = this.q('SELECT seq, d FROM entries WHERE seq > ? ORDER BY seq LIMIT ?', after, limit);
    const entries = [];
    let size = 0;
    for (const r of rows) {
      if (entries.length && size + r.d.length > PULL_BYTES) break;
      entries.push({ seq: r.seq, d: r.d });
      size += r.d.length;
    }
    const last = entries.length ? entries[entries.length - 1].seq : after;
    const max = this.q('SELECT COALESCE(MAX(seq), 0) AS m FROM entries')[0].m;
    // A cursor from the future (the space was emptied) is pulled back so the phone starts over.
    const cursor = Math.min(last, max);
    return json(200, { protocol: PROTOCOL, cursor, hasMore: cursor < max, entries });
  }

  async push(request, stored, hash) {
    const raw = await request.text();
    if (raw.length > MAX_PUSH_BODY) return fail(413, 'too_large');
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return fail(400, 'bad_json');
    }
    const list = body?.entries;
    if (!Array.isArray(list) || !list.length || list.length > MAX_PUSH_ENTRIES) return fail(400, 'bad_entries');
    let add = 0;
    for (const d of list) {
      if (typeof d !== 'string' || !d.length || d.length > MAX_ENTRY_CHARS || !ENTRY_RE.test(d)) return fail(400, 'bad_entries');
      add += d.length;
    }
    if (this.usedBytes() + add > this.maxBytes) return fail(413, 'space_full');
    this.claim(stored, hash);
    const now = Date.now();
    for (const d of list) this.q('INSERT INTO entries (seq, d, at) VALUES ((SELECT COALESCE(MAX(seq), 0) + 1 FROM entries), ?, ?)', d, now);
    this.addBytes(add);
    const max = this.q('SELECT COALESCE(MAX(seq), 0) AS m FROM entries')[0].m;
    return json(200, { accepted: list.length, cursor: max });
  }

  async checkBlobs(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return fail(400, 'bad_json');
    }
    const ids = body?.ids;
    if (!Array.isArray(ids) || ids.length > MAX_CHECK_IDS || !ids.every((i) => typeof i === 'string' && BLOB_RE.test(i))) return fail(400, 'bad_ids');
    const missing = [];
    for (const id of ids) {
      const r = this.q('SELECT COUNT(*) AS c, COALESCE(MAX(parts), 0) AS p FROM blobs WHERE id = ?', id)[0];
      if (r.c === 0 || r.c !== r.p) missing.push(id);
    }
    return json(200, { missing });
  }

  async putBlob(request, url, id, stored, hash) {
    const parts = Number.parseInt(url.searchParams.get('of') || '1', 10);
    const part = Number.parseInt(url.searchParams.get('part') || '0', 10);
    if (!(parts >= 1 && parts <= MAX_BLOB_PARTS) || !(part >= 0 && part < parts)) return fail(400, 'bad_part');
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (!bytes.length) return fail(400, 'empty');
    if (bytes.length > MAX_BLOB_PART) return fail(413, 'too_large');
    const old = this.q('SELECT COALESCE(SUM(LENGTH(data)), 0) AS n FROM blobs WHERE id = ? AND (parts != ? OR part = ?)', id, parts, part)[0].n;
    if (this.usedBytes() - old + bytes.length > this.maxBytes) return fail(413, 'space_full');
    this.claim(stored, hash);
    this.q('DELETE FROM blobs WHERE id = ? AND parts != ?', id, parts);
    this.q('DELETE FROM blobs WHERE id = ? AND part = ?', id, part);
    this.q('INSERT INTO blobs (id, part, parts, data) VALUES (?, ?, ?, ?)', id, part, parts, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    this.addBytes(bytes.length - old);
    return json(200, { ok: true });
  }

  getBlob(url, id) {
    const part = Number.parseInt(url.searchParams.get('part') || '0', 10);
    const row = this.q('SELECT data, parts FROM blobs WHERE id = ? AND part = ?', id, part)[0];
    if (!row) return fail(404, 'no_such_blob');
    return new Response(new Uint8Array(row.data), { status: 200, headers: { 'content-type': 'application/octet-stream', 'x-parts': String(row.parts), 'cache-control': 'no-store' } });
  }

  /** Stops sharing: forgets everything in this space (and the key that claimed it). */
  wipe() {
    this.q('DELETE FROM entries');
    this.q('DELETE FROM blobs');
    this.q('DELETE FROM meta');
    return json(200, { ok: true });
  }
}
