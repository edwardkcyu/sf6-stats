import { useId } from "react";
import { formatLocalDateKey } from "@sf6-stats/shared/daily";
import { formatCharacterName } from "../analytics/math";
import type { DashboardFilters, FilterOptions } from "../types";

export interface FilterBarProps {
  filters: DashboardFilters;
  defaultFilters: DashboardFilters;
  options: FilterOptions;
  disabled?: boolean;
  onChange: (next: DashboardFilters) => void;
  onReset: () => void;
}

export function FilterBar({
  filters,
  defaultFilters,
  options,
  disabled = false,
  onChange,
  onReset,
}: FilterBarProps) {
  const charIdInput = useId();
  const phaseInput = useId();
  const patchInput = useId();
  const dateFromInput = useId();
  const dateToInput = useId();

  const minDate = options.minPlayedAt !== null ? formatLocalDateKey(options.minPlayedAt) : undefined;
  const maxDate = options.maxPlayedAt !== null ? formatLocalDateKey(options.maxPlayedAt) : undefined;

  const isDirty =
    filters.charId !== defaultFilters.charId ||
    filters.phaseId !== defaultFilters.phaseId ||
    filters.patchVersion !== defaultFilters.patchVersion ||
    filters.oppControlType !== defaultFilters.oppControlType ||
    filters.dateFrom !== defaultFilters.dateFrom ||
    filters.dateTo !== defaultFilters.dateTo;

  return (
    <section aria-label="Global Dashboard Filters" className="filter-bar">
      {options.characters.length > 1 && (
        <div className="filter-group">
          <label htmlFor={charIdInput}>Character</label>
          <select
            id={charIdInput}
            disabled={disabled}
            value={filters.charId}
            onChange={(e) => onChange({ ...filters, charId: e.target.value })}
          >
            <option value="all">All Characters</option>
            {options.characters.map((char) => (
              <option key={char} value={char}>
                {formatCharacterName(char)}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="filter-group">
        <label htmlFor={phaseInput}>Phase</label>
        <select
          id={phaseInput}
          disabled={disabled}
          value={filters.phaseId === "all" ? "all" : String(filters.phaseId)}
          onChange={(e) => {
            const raw = e.target.value;
            onChange({
              ...filters,
              phaseId: raw === "all" ? "all" : Number(raw),
            });
          }}
        >
          <option value="all">All Phases</option>
          {options.phases.map((ph) => (
            <option key={ph.phaseId} value={String(ph.phaseId)}>
              {ph.phaseName} (S{ph.season})
            </option>
          ))}
        </select>
      </div>

      <div className="filter-group">
        <label htmlFor={patchInput}>Patch</label>
        <select
          id={patchInput}
          disabled={disabled}
          value={filters.patchVersion}
          onChange={(e) => onChange({ ...filters, patchVersion: e.target.value })}
        >
          <option value="all">All Patches</option>
          {options.patchDetails && options.patchDetails.length > 0
            ? options.patchDetails.map((pt) => (
                <option key={pt.patchVersion} value={pt.patchVersion}>
                  Patch {pt.patchVersion} · {pt.name}
                </option>
              ))
            : options.patches.map((patch) => (
                <option key={patch} value={patch}>
                  Patch {patch}
                </option>
              ))}
        </select>
      </div>

      <fieldset className="filter-fieldset" disabled={disabled}>
        <legend>Opponent Control</legend>
        <div className="segmented-radios">
          {(["all", "classic", "modern"] as const).map((ctrl) => (
            <label key={ctrl} className="radio-pill">
              <input
                type="radio"
                name="opp-control-type"
                value={ctrl}
                checked={filters.oppControlType === ctrl}
                onChange={() => onChange({ ...filters, oppControlType: ctrl })}
              />
              <span>{ctrl === "all" ? "All" : ctrl === "classic" ? "Classic" : "Modern"}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="filter-group">
        <label htmlFor={dateFromInput}>From</label>
        <input
          id={dateFromInput}
          type="date"
          disabled={disabled}
          value={filters.dateFrom}
          min={minDate}
          max={filters.dateTo || maxDate}
          onChange={(e) => onChange({ ...filters, dateFrom: e.target.value })}
        />
      </div>

      <div className="filter-group">
        <label htmlFor={dateToInput}>To</label>
        <input
          id={dateToInput}
          type="date"
          disabled={disabled}
          value={filters.dateTo}
          min={filters.dateFrom || minDate}
          max={maxDate}
          onChange={(e) => onChange({ ...filters, dateTo: e.target.value })}
        />
      </div>

      {isDirty && (
        <div className="filter-actions">
          <button type="button" className="btn-secondary" disabled={disabled} onClick={onReset}>
            Reset Filters
          </button>
        </div>
      )}
    </section>
  );
}
