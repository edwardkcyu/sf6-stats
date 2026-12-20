CREATE TABLE IF NOT EXISTS battle_stats_snapshots (
  snapshot_id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  captured_at                  INTEGER NOT NULL,
  phase_id                     INTEGER NOT NULL REFERENCES phases(phase_id),
  my_cfn_id                    INTEGER NOT NULL DEFAULT 1155748759,
  season_id                    INTEGER,
  corner_time_sec              REAL NOT NULL,
  cornered_time_sec            REAL NOT NULL,
  rank_match_play_count        INTEGER NOT NULL,
  casual_match_play_count      INTEGER NOT NULL,
  battle_hub_match_play_count  INTEGER NOT NULL,
  custom_room_match_play_count INTEGER NOT NULL,
  extra_stats_json             TEXT NOT NULL,
  raw_source                   TEXT NOT NULL DEFAULT 'buckler-play'
);

CREATE INDEX IF NOT EXISTS idx_battle_stats_cfn_phase_time
  ON battle_stats_snapshots(my_cfn_id, phase_id, captured_at DESC, snapshot_id DESC);

CREATE INDEX IF NOT EXISTS idx_battle_stats_cfn_time
  ON battle_stats_snapshots(my_cfn_id, captured_at DESC, snapshot_id DESC);
