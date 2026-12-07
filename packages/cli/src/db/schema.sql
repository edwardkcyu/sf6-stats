PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA temp_store = MEMORY;

CREATE TABLE IF NOT EXISTS phases (
    phase_id      INTEGER PRIMARY KEY,
    season        INTEGER NOT NULL,
    name          TEXT NOT NULL,
    patch_version TEXT NOT NULL,
    starts_at     INTEGER NOT NULL,
    ends_at       INTEGER,
    starting_mr   INTEGER,
    peak_mr       INTEGER,
    ending_mr     INTEGER
);

CREATE TABLE IF NOT EXISTS players (
    cfn_id        INTEGER PRIMARY KEY,
    latest_name   TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL,
    last_seen_at  INTEGER NOT NULL,
    is_rival      INTEGER NOT NULL DEFAULT 0 CHECK (is_rival IN (0, 1)),
    notes         TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
    session_id     TEXT PRIMARY KEY,
    phase_id       INTEGER NOT NULL REFERENCES phases(phase_id),
    started_at     INTEGER NOT NULL,
    ended_at       INTEGER NOT NULL,
    matches_played INTEGER NOT NULL DEFAULT 0,
    wins           INTEGER NOT NULL DEFAULT 0,
    losses         INTEGER NOT NULL DEFAULT 0,
    start_mr       INTEGER,
    end_mr         INTEGER,
    peak_mr        INTEGER,
    low_mr         INTEGER,
    mr_delta       INTEGER,
    focus_goal     TEXT,
    notes          TEXT
);

CREATE TABLE IF NOT EXISTS sets (
    set_id           TEXT PRIMARY KEY,
    phase_id         INTEGER NOT NULL REFERENCES phases(phase_id),
    session_id       TEXT NOT NULL REFERENCES sessions(session_id),
    played_at        INTEGER NOT NULL,
    my_char_id       TEXT NOT NULL DEFAULT 'ryu',
    opp_cfn_id       INTEGER NOT NULL REFERENCES players(cfn_id),
    opp_char_id      TEXT NOT NULL,
    opp_control_type TEXT NOT NULL CHECK (opp_control_type IN ('classic', 'modern', 'dynamic')),
    set_outcome      TEXT NOT NULL CHECK (set_outcome IN (
        'WIN', 'LOSS', 'ONE_AND_DONE_WIN', 'ONE_AND_DONE_LOSS', 'DRAW'
    )),
    games_won        INTEGER NOT NULL,
    games_lost       INTEGER NOT NULL,
    net_mr_delta     INTEGER NOT NULL DEFAULT 0,
    net_lp_delta     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS matches (
    replay_id         TEXT PRIMARY KEY,
    played_at         INTEGER NOT NULL,
    phase_id          INTEGER NOT NULL REFERENCES phases(phase_id),
    session_id        TEXT NOT NULL REFERENCES sessions(session_id),
    set_id            TEXT NOT NULL REFERENCES sets(set_id),
    game_in_set       INTEGER NOT NULL CHECK (game_in_set IN (1, 2, 3)),

    my_cfn_id         INTEGER NOT NULL DEFAULT 1155748759,
    my_char_id        TEXT NOT NULL DEFAULT 'ryu',
    my_control_type   TEXT NOT NULL DEFAULT 'classic' CHECK (my_control_type IN ('classic', 'modern')),
    my_side           INTEGER CHECK (my_side IN (1, 2)),

    result            INTEGER NOT NULL CHECK (result IN (0, 1, 2)),
    rounds_won        INTEGER NOT NULL,
    rounds_lost       INTEGER NOT NULL,
    round_finishes    TEXT,

    rating_type       TEXT NOT NULL CHECK (rating_type IN ('MR', 'LP')),
    my_mr_before      INTEGER,
    my_mr_after       INTEGER,
    mr_delta          INTEGER,
    my_lp_before      INTEGER,
    my_lp_after       INTEGER,
    lp_delta          INTEGER,
    my_rank_code      INTEGER NOT NULL,

    opp_cfn_id        INTEGER NOT NULL REFERENCES players(cfn_id),
    opp_name_snapshot TEXT NOT NULL,
    opp_char_id       TEXT NOT NULL,
    opp_control_type  TEXT NOT NULL CHECK (opp_control_type IN ('classic', 'modern', 'dynamic')),
    opp_mr            INTEGER,
    opp_lp            INTEGER,
    opp_rank_code     INTEGER,

    tags              TEXT,
    notes             TEXT,
    raw_source        TEXT NOT NULL,
    ingested_at       INTEGER NOT NULL
);

-- Composite Indexes Optimized for 100k-Row Analytical Queries
CREATE INDEX IF NOT EXISTS idx_matches_char_phase_time
    ON matches(my_char_id, phase_id, played_at DESC);

CREATE INDEX IF NOT EXISTS idx_matches_matchup
    ON matches(my_char_id, phase_id, opp_char_id, opp_control_type, result);

CREATE INDEX IF NOT EXISTS idx_matches_opp_cfn
    ON matches(opp_cfn_id, played_at DESC);

CREATE INDEX IF NOT EXISTS idx_matches_session
    ON matches(session_id, played_at ASC);

CREATE INDEX IF NOT EXISTS idx_matches_side
    ON matches(my_char_id, phase_id, my_side, result);

CREATE INDEX IF NOT EXISTS idx_sets_matchup
    ON sets(my_char_id, phase_id, opp_char_id, opp_control_type, set_outcome);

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
