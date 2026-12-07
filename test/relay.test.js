import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelayServer } from '../src/dev-server.js';

// With RELAY_URL set the same tests run against a real Worker (for example `wrangler dev`); spaces are random so reruns do not clash.
const rnd = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
const KEY = 'K'.repeat(43);
const OTHER = 'L'.repeat(43);

async function start(opts) {
  const server = process.env.RELAY_URL ? null : createRelayServer(opts);
  if (server) await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = server ? `http://127.0.0.1:${server.address().port}` : process.env.RELAY_URL;
  const call = async (method, path, { key = KEY, body, raw } = {}) => {
    const headers = {};
    if (key) headers.authorization = `Bearer ${key}`;
    let payload;
    if (raw) payload = raw;
    else if (body !== undefined) { payload = JSON.stringify(body); headers['content-type'] = 'application/json'; }
    const res = await fetch(base + path, { method, headers, body: payload });
    const bytes = Buffer.from(await res.arrayBuffer());
    let j = null;
    try { j = JSON.parse(bytes.toString('utf8')); } catch { /* binary */ }
    return { status: res.status, json: j, bytes, headers: res.headers };
  };
  return { base, call, S: process.env.RELAY_URL ? rnd() : 'a'.repeat(32), S2: process.env.RELAY_URL ? rnd() : 'b'.repeat(32), close: () => (server ? new Promise((r) => server.close(r)) : Promise.resolve()) };
}

test('health answers without a key, unknown paths do not exist', async () => {
  const { call, close, S, S2 } = await start();
  try {
    const h = await call('GET', '/v1/health', { key: null });
    assert.equal(h.status, 200);
    assert.equal(h.json.relay, 'familytree-relay');
    assert.equal((await call('GET', '/v1/nope/pull')).status, 404);
    assert.equal((await call('GET', '/other')).status, 404);
  } finally { await close(); }
});

test('a space needs a key; the first write claims it and other keys are refused', async () => {
  const { call, close, S, S2 } = await start();
  try {
    assert.equal((await call('GET', `/v1/${S}/pull`, { key: null })).status, 401);
    assert.equal((await call('GET', `/v1/${S}/pull`, { key: 'short' })).status, 401);
    // reading an unused space is empty and does not claim it
    const empty = await call('GET', `/v1/${S}/pull`, { key: OTHER });
    assert.deepEqual([empty.status, empty.json.entries.length, empty.json.cursor], [200, 0, 0]);
    const first = await call('POST', `/v1/${S}/push`, { body: { entries: ['AAAA'] } });
    assert.equal(first.status, 200);
    assert.equal(first.json.cursor, 1);
    assert.equal((await call('GET', `/v1/${S}/pull`, { key: OTHER })).status, 403);
    assert.equal((await call('POST', `/v1/${S}/push`, { key: OTHER, body: { entries: ['BBBB'] } })).status, 403);
    assert.equal((await call('GET', `/v1/${S}/pull`)).status, 200);
    // another space is independent
    assert.equal((await call('POST', `/v1/${S2}/push`, { key: OTHER, body: { entries: ['CCCC'] } })).status, 200);
  } finally { await close(); }
});

test('entries come back in order with a cursor, and paging works', async () => {
  const { call, close, S, S2 } = await start();
  try {
    for (let i = 0; i < 5; i++) await call('POST', `/v1/${S}/push`, { body: { entries: [`e${i}a`, `e${i}b`] } });
    const all = await call('GET', `/v1/${S}/pull?after=0&limit=500`);
    assert.deepEqual(all.json.entries.map((e) => e.d), ['e0a', 'e0b', 'e1a', 'e1b', 'e2a', 'e2b', 'e3a', 'e3b', 'e4a', 'e4b']);
    assert.deepEqual(all.json.entries.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(all.json.hasMore, false);
    const page = await call('GET', `/v1/${S}/pull?after=2&limit=3`);
    assert.deepEqual(page.json.entries.map((e) => e.seq), [3, 4, 5]);
    assert.equal(page.json.cursor, 5);
    assert.equal(page.json.hasMore, true);
    const rest = await call('GET', `/v1/${S}/pull?after=5&limit=200`);
    assert.equal(rest.json.entries.length, 5);
    assert.equal(rest.json.hasMore, false);
    // a cursor from the future is pulled back
    const future = await call('GET', `/v1/${S}/pull?after=99`);
    assert.equal(future.json.cursor, 10);
    assert.equal(future.json.entries.length, 0);
  } finally { await close(); }
});

test('only well-formed, reasonably small entries are accepted', async () => {
  const { call, close, S, S2 } = await start();
  try {
    const bad = async (entries) => (await call('POST', `/v1/${S}/push`, { body: { entries } })).status;
    assert.equal(await bad([]), 400);
    assert.equal(await bad(['has space']), 400);
    assert.equal(await bad([123]), 400);
    assert.equal(await bad(Array(21).fill('abc')), 400);
    assert.equal(await bad(['x'.repeat(600_001)]), 400);
    assert.equal((await call('POST', `/v1/${S}/push`, { raw: 'not json' })).status, 400);
    assert.equal(await bad(['x'.repeat(600_000)]), 200);
  } finally { await close(); }
});

test('encrypted pictures are stored in parts and reported missing until complete', async () => {
  const { call, close, S, S2 } = await start();
  try {
    await call('POST', `/v1/${S}/push`, { body: { entries: ['AAAA'] } }); // claim
    const id = 'ab'.repeat(32);
    const other = 'cd'.repeat(32);
    let r = await call('POST', `/v1/${S}/blobs/check`, { body: { ids: [id, other] } });
    assert.deepEqual(r.json.missing, [id, other]);
    const p0 = Buffer.alloc(1000, 1), p1 = Buffer.alloc(500, 2);
    assert.equal((await call('PUT', `/v1/${S}/blob/${id}?part=0&of=2`, { raw: p0 })).status, 200);
    r = await call('POST', `/v1/${S}/blobs/check`, { body: { ids: [id] } });
    assert.deepEqual(r.json.missing, [id], 'one of two parts is not enough');
    assert.equal((await call('PUT', `/v1/${S}/blob/${id}?part=1&of=2`, { raw: p1 })).status, 200);
    r = await call('POST', `/v1/${S}/blobs/check`, { body: { ids: [id, other] } });
    assert.deepEqual(r.json.missing, [other]);
    const g0 = await call('GET', `/v1/${S}/blob/${id}?part=0`);
    assert.equal(g0.headers.get('x-parts'), '2');
    assert.deepEqual(g0.bytes, p0);
    assert.deepEqual((await call('GET', `/v1/${S}/blob/${id}?part=1`)).bytes, p1);
    assert.equal((await call('GET', `/v1/${S}/blob/${other}`)).status, 404);
    // bad input
    assert.equal((await call('PUT', `/v1/${S}/blob/notanid?part=0&of=1`, { raw: p0 })).status, 400);
    assert.equal((await call('PUT', `/v1/${S}/blob/${id}?part=2&of=2`, { raw: p0 })).status, 400);
    assert.equal((await call('PUT', `/v1/${S}/blob/${id}?part=0&of=1`, { raw: Buffer.alloc(1_000_001) })).status, 413);
    // a wrong key cannot read or write pictures
    assert.equal((await call('GET', `/v1/${S}/blob/${id}?part=0`, { key: OTHER })).status, 403);
    assert.equal((await call('PUT', `/v1/${S}/blob/${other}?part=0&of=1`, { key: OTHER, raw: p0 })).status, 403);
  } finally { await close(); }
});

test('a space has a size limit', { skip: !!process.env.RELAY_URL }, async () => {
  const { call, close, S, S2 } = await start({ maxBytes: 2000 });
  try {
    assert.equal((await call('POST', `/v1/${S}/push`, { body: { entries: ['x'.repeat(1500)] } })).status, 200);
    const full = await call('POST', `/v1/${S}/push`, { body: { entries: ['y'.repeat(600)] } });
    assert.deepEqual([full.status, full.json.error], [413, 'space_full']);
    const id = 'ef'.repeat(32);
    assert.equal((await call('PUT', `/v1/${S}/blob/${id}?part=0&of=1`, { raw: Buffer.alloc(600) })).status, 413);
    assert.equal((await call('PUT', `/v1/${S}/blob/${id}?part=0&of=1`, { raw: Buffer.alloc(400) })).status, 200);
    // replacing a part does not count twice
    assert.equal((await call('PUT', `/v1/${S}/blob/${id}?part=0&of=1`, { raw: Buffer.alloc(450) })).status, 200);
  } finally { await close(); }
});

test('stopping sharing deletes the stored copy and frees the space for a new key', async () => {
  const { call, close, S, S2 } = await start();
  try {
    await call('POST', `/v1/${S}/push`, { body: { entries: ['AAAA'] } });
    assert.equal((await call('DELETE', `/v1/${S}`, { key: OTHER })).status, 403);
    assert.equal((await call('DELETE', `/v1/${S}`)).status, 200);
    const after = await call('GET', `/v1/${S}/pull?after=0`, { key: OTHER });
    assert.equal(after.json.entries.length, 0);
    assert.equal((await call('POST', `/v1/${S}/push`, { key: OTHER, body: { entries: ['ZZZZ'] } })).status, 200);
  } finally { await close(); }
});
