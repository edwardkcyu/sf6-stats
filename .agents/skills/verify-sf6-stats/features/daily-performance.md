# Feature Map: Daily Performance

## Owned Files & Entry Points

- UI: `packages/web/src/components/KpiStrip.tsx`, `packages/web/src/views/DailyPerformance.tsx`, `packages/web/src/components/EChart.tsx`
- Analytics: `packages/shared/src/daily.ts` (`computeDailyPerformance`), `packages/web/src/analytics/dailyPerformanceView.ts`

## Fixture Expectations (`seed:local`)

- `today`: 5 Phase 14 Ryu MR matches (`3W–2L`, green day, ending on settled `SEED_P14_TODAY_05`).
- `latestDayIsToday === true`, so the 5th KPI card renders label `Today` with a non-empty signed MR delta (not `—` or `Pending`).
- 5 consecutive active local days ending on `today` (includes green days and a red day at `today - 3d`).
- Phase 14 Ryu MR has Elo-eligible matches so `Net MR`, `Perf Rating`, and `Elo Edge` tabs are all visible.

## Verification Steps

1. **Today KPI card**: Confirm the `Today` card renders a signed MR value (e.g., `+... MR`), `3W–2L (60.0%)`, `Edge`, and `PR`.
2. **Chart canvas render**: Confirm `Daily Performance` renders an ECharts `<canvas>` with non-zero width/height (`> 0`).
3. **Metric toggles**:
   - Click `Perf Rating` -> confirm `7-day avg` checkbox hides and chart updates to `Perf Rating` / `Avg Opp MR` / `Closing MR`.
   - Click `Elo Edge` -> confirm chart renders signed `%` bars.
   - Click `Net MR` -> confirm `7-day avg` checkbox reappears and toggling it updates the chart without console errors.
4. **Click-to-filter day drill-down**:
   - Click the `Today` KPI card button OR click a day date button in the `Daily Performance` table -> confirm `Game History` scrolls into view, renders `.day-banner` with the selected local date and timezone badge, and URL updates to `?day=YYYY-MM-DD`.
   - Click `Clear day` -> confirm `.day-banner` disappears and `?day=` is removed from the URL.
5. **Sorting & LP-only mode**:
   - Click a sortable header (e.g., `Games` or `Net MR`) and confirm `aria-sort` toggles.
   - Switch `FilterBar` `Character` to `Ken` -> confirm `Daily Performance` switches to `Net LP` only (hiding `MR / Game`, `Elo Edge`, and `Perf Rating` columns).
6. **Low-sample check**: Filter `Opponent Control` to `Modern` so a day has `< 5` MR games -> confirm `(n<5)` badge appears beside `Perf Rating`.
