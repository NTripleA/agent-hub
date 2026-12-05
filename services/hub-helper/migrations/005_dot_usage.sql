-- M5: Dot, Settings, Usage (BUILD-PLAN.md section 7, M5).

-- Reminders (Dot's, or yours from the Dot screen). Rebuilt so a reminder doesn't need Dot's chat to exist yet:
-- thread_id becomes optional. The table was unused before M5.
CREATE TABLE schedules_new (
  id              TEXT PRIMARY KEY,
  thread_id       TEXT REFERENCES threads(id),
  text            TEXT NOT NULL,
  due_at          TEXT NOT NULL,
  recurrence_json TEXT,
  quiet_until     TEXT,
  status          TEXT NOT NULL CHECK (status IN ('pending','fired','cancelled','failed')),
  created_by      TEXT NOT NULL CHECK (created_by IN ('user','dot','orchestrator')),
  created_at TEXT NOT NULL, fired_at TEXT
);
INSERT INTO schedules_new SELECT id, thread_id, text, due_at, recurrence_json, quiet_until, status, created_by, created_at, fired_at FROM schedules;
DROP TABLE schedules;
ALTER TABLE schedules_new RENAME TO schedules;
CREATE INDEX schedules_due ON schedules (status, due_at);
