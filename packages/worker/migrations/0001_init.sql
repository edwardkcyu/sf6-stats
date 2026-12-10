CREATE TABLE IF NOT EXISTS phases (
  phase_id      INTEGER PRIMARY KEY,
  season        INTEGER NOT NULL,
  name          TEXT NOT NULL,
  patch_version TEXT NOT NULL,
  starts_at     INTEGER NOT NULL,
  ends_at       INTEGER
);

CREATE TABLE IF NOT EXISTS matches (
  replay_id         TEXT PRIMARY KEY,
  played_at         INTEGER NOT NULL,
  phase_id          INTEGER NOT NULL REFERENCES phases(phase_id),
  my_cfn_id         INTEGER NOT NULL DEFAULT 1155748759,
  my_char_id        TEXT NOT NULL DEFAULT 'ryu',
  my_control_type   TEXT NOT NULL DEFAULT 'classic' CHECK (my_control_type IN ('classic', 'modern')),
  my_side           INTEGER CHECK (my_side IN (1, 2)),
  result            INTEGER NOT NULL CHECK (result IN (0, 1, 2)),
  rounds_won        INTEGER NOT NULL,
  rounds_lost       INTEGER NOT NULL,
  round_finishes    TEXT,
  rating_type       TEXT NOT NULL CHECK (rating_type IN ('MR', 'LP')),
  my_mr_reported    INTEGER,
  my_mr_before      INTEGER,
  my_mr_after       INTEGER,
  mr_delta          INTEGER,
  my_lp_reported    INTEGER,
  my_lp_before      INTEGER,
  my_lp_after       INTEGER,
  lp_delta          INTEGER,
  my_rank_code      INTEGER NOT NULL,
  opp_cfn_id        INTEGER NOT NULL,
  opp_name_snapshot TEXT NOT NULL,
  opp_char_id       TEXT NOT NULL,
  opp_control_type  TEXT NOT NULL CHECK (opp_control_type IN ('classic', 'modern', 'dynamic')),
  opp_mr            INTEGER,
  opp_lp            INTEGER,
  opp_rank_code     INTEGER,
  raw_source        TEXT NOT NULL DEFAULT 'buckler-ext',
  ingested_at       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_matches_char_phase_time
  ON matches(my_char_id, phase_id, played_at DESC, replay_id DESC);

CREATE INDEX IF NOT EXISTS idx_matches_time
  ON matches(played_at DESC, replay_id DESC);

CREATE INDEX IF NOT EXISTS idx_matches_opp_cfn
  ON matches(opp_cfn_id, played_at DESC);

CREATE TABLE IF NOT EXISTS rating_snapshots (
  snapshot_id           INTEGER PRIMARY KEY AUTOINCREMENT,
  captured_at           INTEGER NOT NULL,
  phase_id              INTEGER NOT NULL REFERENCES phases(phase_id),
  my_cfn_id             INTEGER NOT NULL DEFAULT 1155748759,
  my_char_id            TEXT NOT NULL,
  master_rating         INTEGER NOT NULL DEFAULT 0,
  master_rating_ranking INTEGER NOT NULL DEFAULT 0,
  league_point          INTEGER,
  league_rank           INTEGER NOT NULL DEFAULT 0,
  season_id             INTEGER,
  raw_source            TEXT NOT NULL DEFAULT 'buckler-play'
);

CREATE INDEX IF NOT EXISTS idx_rating_snapshots_lookup
  ON rating_snapshots(my_cfn_id, my_char_id, phase_id, captured_at DESC);

INSERT OR IGNORE INTO phases (phase_id, season, name, patch_version, starts_at, ends_at) VALUES
  (0, 1, 'Phase 0', '1.00', 1685664000, 1690848000),
  (1, 1, 'Phase 1', '1.00', 1690848000, 1698822000),
  (2, 1, 'Phase 2', '1.02', 1698822000, 1706745600),
  (3, 1, 'Phase 3', '1.03', 1706745600, 1714521600),
  (4, 2, 'Phase 4', '2.00', 1714521600, 1722470400),
  (5, 2, 'Phase 5', '2.01', 1722470400, 1730419200),
  (6, 2, 'Phase 6', '2.02', 1730419200, 1738713600),
  (7, 2, 'Phase 7', '2.03', 1738713600, 1746057600),
  (8, 3, 'Phase 8', '3.00', 1746057600, 1754006400),
  (9, 3, 'Phase 9', '3.01', 1754006400, 1761955200),
  (10, 3, 'Phase 10', '3.02', 1761955200, 1769904000),
  (11, 3, 'Phase 11', '3.03', 1769904000, 1777593600),
  (12, 4, 'Phase 12', '4.00', 1777593600, 1785542400),
  (13, 4, 'Phase 13', '4.01', 1785542400, 1793491200),
  (14, 4, 'Phase 14', '4.02', 1793491200, NULL);
