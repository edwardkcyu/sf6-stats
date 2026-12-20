# Feature Map: Worker API, Auth, CORS & Cache Headers

## Owned Files & Entry Points

- Worker router & headers: `packages/worker/src/index.ts`, `packages/worker/wrangler.jsonc`
- Auth & CORS: `packages/worker/src/auth.ts`
- Handlers: `packages/worker/src/queries.ts`, `packages/worker/src/ingest.ts`
- Unit coverage: `packages/worker/test/worker.test.ts`, `packages/worker/test/backfill.test.ts`

## Route & Header Matrix

| Route | Method | Auth | Required Headers / Behavior |
| :--- | :--- | :--- | :--- |
| `/api/health` | `GET` | Public | `200`, `Cache-Control: public, max-age=0, must-revalidate`, `CDN-Cache-Control: public, max-age=3600`, `Cache-Tag: sf6-read, sf6-health`, `Vary: Origin`, `X-Content-Type-Options: nosniff` |
| `/api/trajectory` | `GET` | Public | Same public read headers with `Cache-Tag: sf6-read, sf6-trajectory` |
| `/api/history` | `GET` | Public | Same public read headers with `Cache-Tag: sf6-read, sf6-history` |
| `/api/play-stats` | `GET` | Public | Same public read headers with `Cache-Tag: sf6-read, sf6-play-stats` |
| `/api/known-replays` | `GET` | Bearer `INGEST_TOKEN` | `401` missing/bad token, `503` if token unset, `403` untrusted `Origin`, `Cache-Control: no-store` |
| `/api/ingest` | `POST` | Bearer `INGEST_TOKEN` | `401`/`503`/`403` guards; supports `?purge=true|false|force`; idempotent on `replay_id` `PRIMARY KEY`; `Cache-Control: no-store` |
| `/api/export.jsonl` | `GET` | Bearer `INGEST_TOKEN` | `application/x-ndjson; charset=utf-8`, `Cache-Control: no-store` |
| `/` and `/<spa-path>` | `GET` | Public | `200` `text/html` served via `env.ASSETS.fetch` (`run_worker_first: ["/api/*"]`) |

## Live `curl` Verification Commands (Local `wrangler dev --local` on `:8787`)

1. **Public read headers**:
   ```bash
   curl -i -s http://127.0.0.1:8787/api/health
   curl -i -s http://127.0.0.1:8787/api/trajectory | head -n 20
   curl -i -s http://127.0.0.1:8787/api/history | head -n 20
   curl -i -s http://127.0.0.1:8787/api/play-stats | head -n 20
   ```
   Confirm `200` and exact `Cache-Tag`, `CDN-Cache-Control`, `Cache-Control`, `Vary: Origin`, and `X-Content-Type-Options: nosniff` headers.
2. **SPA fallback**:
   ```bash
   curl -i -s "http://127.0.0.1:8787/?rival=900000001" | head -n 15
   ```
   Confirm `200` and `Content-Type: text/html`.
3. **Auth rejection (`401`)**:
   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" -X POST http://127.0.0.1:8787/api/ingest
   curl -s -o /dev/null -w "%{http_code}\n" -X POST \
     -H "Authorization: Bearer wrong-token" \
     -H "Content-Type: application/json" \
     -d '{"archiveMatches":[]}' \
     http://127.0.0.1:8787/api/ingest
   ```
   Confirm both return `401`.
4. **CORS rejection (`403`)**:
   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" -X POST \
     -H "Origin: https://evil.example" \
     -H "Authorization: Bearer local-verify-only-token" \
     -H "Content-Type: application/json" \
     -d '{"archiveMatches":[]}' \
     http://127.0.0.1:8787/api/ingest
   ```
   Confirm `403`.
5. **Idempotent duplicate `replay_id` ingest (`200`)**:
   Post a synthetic payload containing `SEED_VERIFY_PROBE_1` with `Authorization: Bearer local-verify-only-token` twice:
   - First call: `insertedCount: 1, duplicateCount: 0`.
   - Second call: `insertedCount: 0, duplicateCount: 1`.
   - Re-run `bun run --cwd packages/worker test` afterward to verify `ctx.cache.purge({ tags: ["sf6-read"] })` unit assertions (local `wrangler dev --local` does not execute production edge cache purge).
