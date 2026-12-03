# `@sf6-stats/extension`

Manifest V3 Chrome extension and standalone bookmarklet for capturing Street Fighter 6 Ranked matches from your already-authenticated Buckler's Boot Camp session (`CFN 1155748759`, primary character `ryu`).

## Build

From the repository root:

```bash
bun run --cwd packages/extension build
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
4. Log in to Buckler's Boot Camp in Chrome and open:
   `https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank`

## Sync Workflows

- **Direct Local Ingest (Recommended)**:
  1. Start the local listener in a terminal: `bun run sf6 listen` (`http://127.0.0.1:47654`).
  2. Click the extension icon and press **Sync Ranked Matches**.
  3. The extension queries `/known-replays`, paginates pages `1..10` with a 2.5–3.0s jittered delay, stops immediately on the first known `replay_id`, and `POST`s unseen matches to `/ingest`.
- **Offline JSON Fallback**:
  If `sf6 listen` is not running (or you click **Download Batch JSON**), the extension downloads `buckler_batch_<timestamp>.json`. Move it into `data/inbox/` and run `bun run sf6 ingest`.
- **Bookmarklet Alternative**:
  Create a browser bookmark whose URL is the contents of `packages/extension/dist/bookmarklet.url.txt`, then click it while viewing your Buckler Ranked Battlelog.

## Live Calibration Checklist (`1155748759`)

Before locking `post-match` vs `pre-match` MR snapshot timing in `config/` or `sf6 rebuild`, verify once against a real logged-in Buckler capture:

1. Open `https://www.streetfighter.com/6/buckler/en/profile/1155748759/battlelog/rank` after playing at least 2 consecutive Master-rate Ranked matches.
2. Run **Sync Ranked Matches** (or **Download Batch JSON**).
3. Check the popup's `MR Calibration` line (or `calibration` field in `buckler_batch_*.json`):
   - Confirm `newestMatchMr` matches your current profile header MR (`post-match`) rather than your MR before your last game (`pre-match`).
   - Confirm `postMatchConsistent > preMatchConsistent` across consecutive Ryu matches.
4. Spot-check Year 2/3 DLC `character_id` / `character_tool_name` values against `packages/shared/src/constants.ts`.
