// Family Tree relay: a Cloudflare Worker with one SQLite Durable Object per family space.
// Phones talk to  https://<your-worker>/v1/<space>/...  with  Authorization: Bearer <key-derived token>.
// Everything stored is encrypted on the phones; this code cannot read it.
import { SpaceLogic, PROTOCOL } from './space.js';

const SPACE_RE = /^[0-9a-f]{32}$/;
const NAME = 'familytree-relay';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/v1/health')) {
      return json(200, { ok: true, relay: NAME, protocol: PROTOCOL });
    }
    if (parts[0] !== 'v1' || !SPACE_RE.test(parts[1] || '')) return json(404, { error: 'not_found' });
    const stub = env.SPACES.get(env.SPACES.idFromName(parts[1]));
    return stub.fetch(request);
  },
};

/** One family space. Durable Objects run one request at a time, so claiming and appending never race. */
export class Space {
  constructor(state, env) {
    const max = Number.parseInt(env.MAX_SPACE_BYTES || '', 10);
    this.logic = new SpaceLogic(state.storage.sql, Number.isFinite(max) && max > 0 ? { maxBytes: max } : {});
  }

  async fetch(request) {
    const parts = new URL(request.url).pathname.split('/').filter(Boolean); // v1, <space>, ...rest
    return this.logic.handle(request, parts.slice(2).join('/'));
  }
}
