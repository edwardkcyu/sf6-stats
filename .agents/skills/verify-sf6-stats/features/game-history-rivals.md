# Feature Map: Game History & Rivals

## Owned Files & Entry Points

- UI: `packages/web/src/views/GameHistory.tsx`, `packages/web/src/App.tsx`
- Helpers: `packages/web/src/analytics/urlState.ts`, `packages/web/src/analytics/gameHistoryView.ts`
- API: `packages/worker/src/queries.ts` (`handleHistory`)

## Fixture Expectations (`seed:local`)

- Default `char=ryu, phase=14` has **26 matches**, so default `Rows = 25` yields **`Page 1 of 2`** (`Next`/`Last` enabled).
- Recurring rival `900000001` has matches across Phase 13 and Phase 14 with **2 alias snapshots**: `"BOT_KEN_ALPHA"` (older) and `"BOT_KEN_PRIME"` (latest).
- Single-match opponents (`900000005` `BOT_GUILE_EPSILON`, `900000006` `BOT_AKUMA_ZETA`) are excluded when `Recurring rivals (2+)` is checked.

## Verification Steps

1. **Pagination**: Confirm initial table shows `Showing 1–25 of 26 matches · Page 1 of 2`. Click `Next` -> confirm `26–26 of 26` and `Page 2 of 2`; click `Prev` or `First` -> returns to page 1.
2. **Rows selector**: Change `Rows` to `50` -> confirm all 26 rows render on `Page 1 of 1`; restore to `25`.
3. **Debounced search (`q`)**: Type `BOT_CAMMY` in `Search` -> wait `> 200ms` (150ms debounce) and verify rows filter to `BOT_CAMMY_BETA`. Clear search.
4. **Result & recurring filters**:
   - Click `Wins` / `Losses` -> confirm only matching `WIN` / `LOSS` badges remain; return to `All`.
   - Toggle `Recurring rivals (2+)` -> confirm single-match opponents disappear. Uncheck afterward.
5. **Column sorting**: Click `Rival MR`, `MR Transition`, and `Δ MR` headers -> verify `aria-sort` flips `descending` / `ascending` and rows re-order cleanly.
6. **Rival pinning & alias history**:
   - Click `BOT_KEN_PRIME` in a match row -> confirm `.rival-banner` opens showing `CFN 900000001`, lifetime H2H, and `Buckler Profile` link (`target="_blank" rel="noopener noreferrer"`).
   - Confirm older rows vs `900000001` display the alias badge `was BOT_KEN_ALPHA` (or `2 names`).
   - Confirm URL updates to `?rival=900000001`.
7. **Replay copy button**: Click a `SEED_*` replay ID button -> confirm label changes briefly to `Copied`.
8. **URL round-trip (`?rival=&day=`)**:
   - With a rival and day both pinned (`/?rival=900000001&day=<today>`), reload the page -> confirm both `.rival-banner` and `.day-banner` restore automatically.
   - Use browser Back/Forward (`popstate`) -> confirm URL and pinned banners stay in sync.
   - Click `Clear rival` and `Clear day` -> confirm clean `/` URL.
