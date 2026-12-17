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
