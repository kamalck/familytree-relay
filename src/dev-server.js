// The same relay logic on plain Node (node:sqlite), for tests and for trying the app at home:
//   node src/dev-server.js [port]      (spaces live in memory and vanish when you stop it)
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { SpaceLogic, PROTOCOL } from './space.js';

/** Gives node:sqlite the small slice of the Durable Object SQL API that SpaceLogic uses. */
function adapt(db) {
  return {
    exec(query, ...binds) {
      const fixed = binds.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b));
      const rows = db.prepare(query).all(...fixed);
      return { toArray: () => rows };
    },
  };
}

export function createRelayServer({ maxBytes } = {}) {
  const spaces = new Map();
  const logicFor = (id) => {
    if (!spaces.has(id)) spaces.set(id, new SpaceLogic(adapt(new DatabaseSync(':memory:')), maxBytes ? { maxBytes } : {}));
    return spaces.get(id);
  };
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://relay.local');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);
      let out;
      const parts = url.pathname.split('/').filter(Boolean);
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/v1/health')) {
        out = new Response(JSON.stringify({ ok: true, relay: 'familytree-relay', protocol: PROTOCOL }), { headers: { 'content-type': 'application/json' } });
      } else if (parts[0] !== 'v1' || !/^[0-9a-f]{32}$/.test(parts[1] || '')) {
        out = new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } });
      } else {
        const request = new Request(url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body });
        out = await logicFor(parts[1]).handle(request, parts.slice(2).join('/'));
      }
      res.writeHead(out.status, Object.fromEntries(out.headers));
      res.end(Buffer.from(await out.arrayBuffer()));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'server_error', detail: String(e?.message || e) }));
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.argv[2] || process.env.PORT || 8787);
  const server = createRelayServer();
  server.listen(port, '127.0.0.1', () => console.log(`Family Tree relay (local, in memory) on http://127.0.0.1:${server.address().port}`));
}
