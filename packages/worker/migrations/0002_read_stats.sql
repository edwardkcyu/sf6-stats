CREATE INDEX IF NOT EXISTS idx_matches_ingested_at
  ON matches(ingested_at DESC);

CREATE INDEX IF NOT EXISTS idx_rating_snapshots_captured_at
  ON rating_snapshots(captured_at DESC);

CREATE TABLE IF NOT EXISTS match_char_stats (
  my_char_id TEXT PRIMARY KEY,
  games      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS match_phase_stats (
  phase_id INTEGER PRIMARY KEY REFERENCES phases(phase_id),
  games    INTEGER NOT NULL DEFAULT 0
);

INSERT INTO match_char_stats (my_char_id, games)
SELECT my_char_id, COUNT(*)
FROM matches
GROUP BY my_char_id
ON CONFLICT(my_char_id) DO UPDATE SET games = excluded.games;

INSERT INTO match_phase_stats (phase_id, games)
SELECT phase_id, COUNT(*)
FROM matches
GROUP BY phase_id
ON CONFLICT(phase_id) DO UPDATE SET games = excluded.games;

CREATE TRIGGER IF NOT EXISTS trg_matches_after_insert
AFTER INSERT ON matches
BEGIN
  INSERT INTO match_char_stats (my_char_id, games)
  VALUES (NEW.my_char_id, 1)
  ON CONFLICT(my_char_id) DO UPDATE SET games = games + 1;

  INSERT INTO match_phase_stats (phase_id, games)
  VALUES (NEW.phase_id, 1)
  ON CONFLICT(phase_id) DO UPDATE SET games = games + 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_matches_after_delete
AFTER DELETE ON matches
BEGIN
  UPDATE match_char_stats
  SET games = MAX(games - 1, 0)
  WHERE my_char_id = OLD.my_char_id;

  DELETE FROM match_char_stats
  WHERE my_char_id = OLD.my_char_id AND games <= 0;

  UPDATE match_phase_stats
  SET games = MAX(games - 1, 0)
  WHERE phase_id = OLD.phase_id;

  DELETE FROM match_phase_stats
  WHERE phase_id = OLD.phase_id AND games <= 0;
END;

CREATE TRIGGER IF NOT EXISTS trg_matches_after_update_dims
AFTER UPDATE OF my_char_id, phase_id ON matches
WHEN OLD.my_char_id != NEW.my_char_id OR OLD.phase_id != NEW.phase_id
BEGIN
  UPDATE match_char_stats
  SET games = MAX(games - 1, 0)
  WHERE my_char_id = OLD.my_char_id AND OLD.my_char_id != NEW.my_char_id;

  DELETE FROM match_char_stats
  WHERE my_char_id = OLD.my_char_id AND games <= 0 AND OLD.my_char_id != NEW.my_char_id;

  INSERT INTO match_char_stats (my_char_id, games)
  SELECT NEW.my_char_id, 1
  WHERE OLD.my_char_id != NEW.my_char_id
  ON CONFLICT(my_char_id) DO UPDATE SET games = games + 1;

  UPDATE match_phase_stats
  SET games = MAX(games - 1, 0)
  WHERE phase_id = OLD.phase_id AND OLD.phase_id != NEW.phase_id;

  DELETE FROM match_phase_stats
  WHERE phase_id = OLD.phase_id AND games <= 0 AND OLD.phase_id != NEW.phase_id;

  INSERT INTO match_phase_stats (phase_id, games)
  SELECT NEW.phase_id, 1
  WHERE OLD.phase_id != NEW.phase_id
  ON CONFLICT(phase_id) DO UPDATE SET games = games + 1;
END;
