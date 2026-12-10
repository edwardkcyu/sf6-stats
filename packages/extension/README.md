# `@sf6-stats/extension`

Manifest V3 Chrome extension and standalone bookmarklet for capturing Street Fighter 6 Ranked matches from your already-authenticated Buckler's Boot Camp session (`CFN 1155748759`, primary character `ryu`).

## Build

From the repository root:

```bash
bun run --cwd packages/extension build
```

To embed a custom Cloudflare Worker origin into `dist/manifest.json` (`host_permissions` and `externally_connectable`):

```bash
SF6_WORKER_ORIGIN="https://sf6-stats.<your-subdomain>.workers.dev" bun run --cwd packages/extension build
```

Artifacts are written to `packages/extension/dist/`:
- `manifest.json`, `popup.html`, `popup.css`, `popup.js`
- `background.js` (MV3 service worker)
- `content.js` (Buckler page script)
- `bookmarklet.js` and `bookmarklet.url.txt` (`javascript:...` URL)

## Install in Chrome (Unpacked)

1. Run `bun run --cwd packages/extension build`.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Click **Load unpacked** and select `packages/extension/dist`.
4. Log in to Buckler's Boot Camp in Chrome at least once:
   `https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank`

## Sync Workflows

- **Automated Daily & Remote Worker Sync (Recommended)**:
  1. Open the extension popup **Settings** and set **Ingest Server URL** to your Cloudflare Worker origin (e.g. `https://sf6-stats.<subdomain>.workers.dev`).
  2. Paste your Worker `INGEST_TOKEN` into **Ingest Bearer Token** and click **Save Settings**.
  3. The MV3 service worker fetches Buckler directly using Chrome's cookie jar (`credentials: "include"`) — **no open Buckler tab is required**.
  4. A 60-minute `chrome.alarms` heartbeat runs an automatic catch-up sync once every 24 hours (resilient to Mac sleep), or you can trigger an instant sync from the popup, via `Alt+Shift+S`, or from the web dashboard's **Sync Now** button (`externally_connectable`).
  5. If your Capcom ID session expires, the extension overlays an amber `AUTH` badge on the extension icon; open the popup and click **Open Battlelog** (or visit Buckler directly) to sign in and auto-resume.
- **Direct Local CLI Ingest**:
  1. Start the local listener in a terminal: `bun run sf6 listen` (`http://127.0.0.1:47654`).
  2. Keep **Ingest Server URL** as `http://127.0.0.1:47654` and click **Sync Ranked Matches**.
- **Offline JSON Fallback**:
  If `sf6 listen` is not running (or you click **Download Batch JSON**), the extension downloads `buckler_batch_<timestamp>.json`. Move it into `data/inbox/` and run `bun run sf6 ingest`.
- **Bookmarklet Alternative**:
  Create a browser bookmark whose URL is the contents of `packages/extension/dist/bookmarklet.url.txt`, then click it while viewing your Buckler Ranked Battlelog.

## Live Calibration Checklist (`1155748759`)

Verified against a live 100-match capture of `1155748759` (`2026-12-03`):
- **Snapshot Timing**: Buckler's `master_rating` is **`pre-match`** (`99/99` intra-phase transitions consistent, `0` Elo anomalies). `@sf6-stats/cli` defaults to `DEFAULT_SNAPSHOT_TIMING = "pre-match"`.
- **Character IDs**: Verified `25=sagat`, `26=bison` (`vega`), `27=terry`, `28=mai`, `29=elena`, `30=cviper`, `31=alex`, `32=ingrid`, `33=yasmine`, `34=arjun` in `@sf6-stats/shared`.
