-- "Always allow" rules (approvals/policy.ts): Claude permission rules the hub answers by itself and sends with
-- every message. `thread` rules belong to one chat; `global` rules to every hub session.
CREATE TABLE IF NOT EXISTS permission_rules (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('thread','global')),
  thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  rule TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK ((scope = 'thread') = (thread_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS permission_rules_unique ON permission_rules(scope, COALESCE(thread_id, ''), rule);

-- Messages written while the agent works: sent, oldest first, when its run ends.
CREATE TABLE IF NOT EXISTS queued_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS queued_messages_thread ON queued_messages(thread_id, created_at);
