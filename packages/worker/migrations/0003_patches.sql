CREATE TABLE IF NOT EXISTS patches (
  patch_version TEXT PRIMARY KEY,
  season        INTEGER NOT NULL,
  name          TEXT NOT NULL,
  starts_at     INTEGER NOT NULL,
  ends_at       INTEGER
);

CREATE INDEX IF NOT EXISTS idx_patches_starts_at
  ON patches(starts_at DESC);

INSERT INTO patches (patch_version, season, name, starts_at, ends_at) VALUES
  ('1.00',   1, 'Launch (Phase 0–1)',     1685664000, 1698822000),
  ('1.02',   1, 'Phase 2',                1698822000, 1706745600),
  ('1.03',   1, 'Phase 3',                1706745600, 1714521600),
  ('2.00',   2, 'Season 2 Launch',        1714521600, 1722470400),
  ('2.01',   2, 'Phase 5',                1722470400, 1730419200),
  ('2.02',   2, 'Phase 6',                1730419200, 1738713600),
  ('2.03',   2, 'Phase 7',                1738713600, 1746057600),
  ('3.00',   3, 'Season 3 Launch',        1746057600, 1754006400),
  ('3.01',   3, 'Phase 9',                1754006400, 1761955200),
  ('3.02',   3, 'Phase 10',               1761955200, 1769904000),
  ('3.03',   3, 'Phase 11',               1769904000, 1777593600),
  ('4.00',   4, 'Season 4 Launch',        1777593600, 1785542400),
  ('4.01',   4, 'Phase 13',               1785542400, 1793491200),
  ('4.02',   4, 'Phase 14 Launch',        1793491200, 1797494400),
  ('4.02.1', 4, 'Dec 17, 2026 Balance',   1797494400, NULL)
ON CONFLICT(patch_version) DO UPDATE SET
  season = excluded.season,
  name = excluded.name,
  starts_at = excluded.starts_at,
  ends_at = excluded.ends_at;
