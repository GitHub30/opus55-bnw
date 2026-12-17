CREATE TABLE IF NOT EXISTS players (
  client_id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  board TEXT NOT NULL,
  client_id TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('victory', 'defeat')),
  score INTEGER NOT NULL,
  stars INTEGER NOT NULL,
  time_s REAL NOT NULL,
  lang TEXT,
  created_at INTEGER NOT NULL,
  ip_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_scores_board ON scores (board, score DESC, time_s ASC);
CREATE INDEX IF NOT EXISTS idx_scores_client ON scores (client_id, created_at);
CREATE INDEX IF NOT EXISTS idx_scores_ip ON scores (ip_hash, created_at);

-- Diagnostics (POST /v1/t): one row per event. `session` is a random id per page load (not the ranking
-- client id); `ts` is server time (ms); JSON columns are re-serialized and clipped to 4 KB by the worker.
-- No IP addresses: `ip_hash` is the same salted daily hash as above (rate limits only). Rows older than
-- 90 days are deleted by the worker's daily cron trigger.
CREATE TABLE IF NOT EXISTS telemetry (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  client_ts INTEGER,
  session TEXT NOT NULL,
  seq INTEGER,
  kind TEXT NOT NULL,
  message TEXT,
  stack TEXT,
  src TEXT,
  app_version TEXT,
  page TEXT,
  lang TEXT,
  ua TEXT,
  uach TEXT,
  device TEXT,
  extra TEXT,
  country TEXT,
  ip_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_telemetry_ts ON telemetry (ts);
CREATE INDEX IF NOT EXISTS idx_telemetry_kind ON telemetry (kind, ts);
CREATE INDEX IF NOT EXISTS idx_telemetry_session ON telemetry (session);
CREATE INDEX IF NOT EXISTS idx_telemetry_ip ON telemetry (ip_hash, ts);
