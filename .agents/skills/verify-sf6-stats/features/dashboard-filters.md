# Feature Map: Dashboard Filters

## Owned Files & Entry Points

- UI: `packages/web/src/components/FilterBar.tsx`, `packages/web/src/App.tsx`
- URL/Epoch conversion: `packages/web/src/api/client.ts` (`resolveEpochDateBounds`, `buildTrajectoryUrl`, `buildHistoryUrl`)
- API: `packages/worker/src/queries.ts` (`parseCommonFilters`, `resolveEffectivePhaseId`, `loadFilterOptions`)

## Fixture Expectations (`seed:local`)

- `options.characters`: `["ryu", "ken"]` (dropdown is visible because `options.characters.length > 1`; if only 1 character exists, the dropdown is intentionally hidden).
- `options.phases`: `[Phase 14 (S4), Phase 13 (S4)]` (default auto-resolved scope is `char=ryu, phase=14`).
- Opponent control types: both `classic` and `modern` (`BOT_CAMMY_BETA`, `BOT_LUKE_DELTA`) exist in Phase 14.

## Verification Steps

1. **Default scope**: On initial load, confirm `Phase` defaults to `Phase 14 (S4)` and `Opponent Control` defaults to `All`. Confirm `Reset Filters` button is hidden while at defaults.
2. **Character switch (`ken` & `all`)**:
   - Select `Ken` -> verify `MR / LP Score Trajectory` switches to LP mode, `Daily Performance` shows `Net LP` only (no `Perf Rating` / `Elo Edge` tabs), and `Reset Filters` appears.
   - Select `All Characters` -> verify `MR` and `LP` metric toggles appear and `Daily Performance` displays `Multi-Char` badges on days containing both Ryu and Ken matches (`today - 1d`, `today`).
3. **Phase switch (`13` & `all`)**:
   - Select `Phase 13 (S4)` -> verify trajectory and history show Phase 13 matches and `SEED_P13_MR_04` shows `pending` (unsettled, never leaking `mr_delta` into Phase 14).
   - Select `All Phases` -> verify trajectory splits cleanly on the `Phase Reset` boundary with no line connecting Phase 13 to Phase 14.
4. **Opponent control filter**:
   - Select `Modern` -> verify only `modern` opponent rows appear in `Game History`.
5. **Local-timezone date range (`From` / `To`)**:
   - Set `From` and `To` to the same day (`today`) -> confirm `/api/trajectory` and `/api/history` requests include `fromTs` and `toTs` (never `from`/`to` combined) and `Daily Performance` narrows to 1 day.
   - If a day is pinned and falls outside `From`/`To`, verify `.day-banner` shows the `Outside FilterBar date range` warning badge.
6. **Reset**: Click `Reset Filters` -> confirm default `ryu` + `Phase 14` + `All` control + empty dates are restored and `Reset Filters` disappears.
