# Family Tree relay

> This repository is a copy of the `relay/` folder of the Family Tree project, kept separate so that Cloudflare only needs access to this code. Change it in the main project and copy it here with `scripts/sync-relay.sh`.

A tiny Cloudflare Worker that lets Family Tree phones **share one tree without running a server**.
Each phone keeps its own copy of the tree; the relay only stores an **encrypted** copy of the changes so that
phones can pick them up whenever they are online. It cannot read names, dates, notes or pictures: everything is
locked on the phone with a key that never leaves your family's phones.

You deploy it once, to your own free Cloudflare account. Nothing here runs in Docker and Deploy Manager does not
touch it.

## Set it up (about 10 minutes)

You need a Cloudflare account (the free plan is enough) and Node 18 or newer on any computer.

1. Open a terminal in this folder and sign in to Cloudflare:
   ```bash
   npx wrangler login
   ```
2. Deploy:
   ```bash
   npx wrangler deploy
   ```
   The first time, Cloudflare asks you to pick a free `workers.dev` name. When it finishes it prints the address,
   for example `https://familytree-relay.yourname.workers.dev`.
3. Check it: open `https://familytree-relay.yourname.workers.dev/v1/health` in a browser. It should answer
   `{"ok":true,"relay":"familytree-relay","protocol":1}`.
4. On the **first phone**: Settings > *Share without a server* > type the address > *Start sharing*.
5. On every **other phone**: Settings > *Share without a server* > scan the QR code (or paste the code) that the
   first phone shows under Sync > *Add another phone*.

That is all. There is nothing to log in to, no accounts and no Cloudflare Access to configure for the relay.

### Or without a terminal (Cloudflare builds it from GitHub)

1. In the Cloudflare dashboard open **Workers & Pages > Create > Import a repository** and connect GitHub.
2. Choose this relay's repository, name the Worker `familytree-relay` (it must match `name` in `wrangler.toml`), leave the
   build command empty and the deploy command at `npx wrangler deploy`. If you use the main project's `relay/` folder
   instead of a separate relay repository, set **Root directory** to `relay`.
3. Save and deploy, then open `<address>/v1/health` as in step 3 above.

Every push to the branch redeploys the Worker. The project keeps the relay in its own small repository so that Cloudflare
only ever needs access to this code (see `docs/RELAY-REPO.md` in the main project).

## What the relay can and cannot see

| It stores | It can read it? |
|---|---|
| Changes to people and relationships, as sealed AES-256-GCM blobs | No |
| Full-size pictures, sealed the same way, under a name that hides the picture's checksum | No |
| How many entries and bytes there are, and when they arrive | Yes |

* Access is by key: a phone proves it knows the family's secret key with a token derived from it. The relay keeps only
  a hash of that token. Without the key, nobody can read or add anything to your space.
* **Anyone who has the sharing code (QR) can read and change your tree.** Show it only to family. There is no way
  to remove one phone: to lock a phone out, use *Stop sharing and delete the relay copy* and start a new space (a new key).
* Phones never lose their tree when the relay goes away: every phone keeps its own full copy.
* The relay is meant for family-sized trees. One space may hold up to 256 MB of encrypted data (`MAX_SPACE_BYTES` in
  `wrangler.toml`). The free Cloudflare plan allows far more requests than a family uses.
* Clashes are settled the same way on every phone: **the newest edit of a person wins**. (With a family server the
  admin can also review clashes; the relay has nobody to ask.)

## Stopping

* In the app: Sync tab > *Stop sharing and delete the relay copy* removes everything the relay holds for your family.
* To remove the whole relay from Cloudflare: `npx wrangler delete`.

## How it works (for developers)

* `src/space.js`: all of the logic for one family space (a SQLite database inside one Durable Object).
* `src/worker.js`: routes `/v1/<space>/...` to that space's Durable Object.
* `src/dev-server.js`: the same logic on plain Node (`node:sqlite`) for tests and for trying it at home:
  `node src/dev-server.js 8787` (data is kept in memory only).

All requests except `GET /v1/health` carry `Authorization: Bearer <token>`, where the token and the space id are derived
from the 32-byte space key with HKDF-SHA256 (see `RelayKeys` in `android/core/.../RelayCrypto.kt`; a test pins the exact values).

| Request | What it does |
|---|---|
| `POST /v1/<space>/push` `{entries:[sealed text...]}` | appends entries (the first write claims the space for that key) |
| `GET /v1/<space>/pull?after=<seq>&limit=<n>` | entries after a cursor, in order |
| `POST /v1/<space>/blobs/check` `{ids:[...]}` | which pictures the relay does not have completely |
| `PUT /v1/<space>/blob/<id>?part=<i>&of=<n>` | one part (at most 1 MB) of a sealed picture |
| `GET /v1/<space>/blob/<id>?part=<i>` | one part of a sealed picture (`x-parts` tells how many) |
| `DELETE /v1/<space>` | forgets everything stored for the space |

The sync protocol is mirrored in `android/core/src/main/kotlin/com/familytree/core/RelayClient.kt`,
`RelayCrypto.kt` and `RelaySync.kt`; change them together.

## Tests

```bash
npm test                                  # runs the relay on Node
npx wrangler dev --port 8788 &                        # or on the real Workers runtime...
RELAY_URL=http://localhost:8788 npm test              # ...and run the same tests against it
```

The Android core tests (`cd android && ./gradlew :core:test`) start the Node relay and sync two simulated phones through it
(`RelayIntegrationTest`); set `FT_RELAY_URL` to point them at another relay instead.
