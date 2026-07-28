CREATE TABLE IF NOT EXISTS verdicts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset TEXT NOT NULL,
  threatLevel TEXT NOT NULL,
  riskAction TEXT NOT NULL,
  riskReason TEXT,
  summary TEXT,
  confidenceScore INTEGER,
  sourcesChecked TEXT,
  brightDataCallsUsed INTEGER,
  timestamp TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS monitors (
  id TEXT PRIMARY KEY,
  assets TEXT NOT NULL,
  intervalSeconds INTEGER NOT NULL,
  webhookUrl TEXT,
  startedAt TEXT NOT NULL
);
