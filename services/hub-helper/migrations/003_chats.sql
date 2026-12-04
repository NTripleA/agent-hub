-- M3: chats (BUILD-PLAN.md section 7, M3; section 5, handoffs).

-- A session adopted from Chats hasn't seen its hub_ref yet; the first message the hub sends carries it.
ALTER TABLE thread_sessions ADD COLUMN preamble_sent INTEGER NOT NULL DEFAULT 1;
-- 0 when the folder has its own .mcp.json, so this Claude session runs without the hub tools.
ALTER TABLE thread_sessions ADD COLUMN hub_tools INTEGER NOT NULL DEFAULT 1;

-- What the handoff switches to, and why it failed.
ALTER TABLE handoffs ADD COLUMN to_agent TEXT CHECK (to_agent IN ('claude','codex'));
ALTER TABLE handoffs ADD COLUMN selection_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE handoffs ADD COLUMN error TEXT;

CREATE INDEX IF NOT EXISTS handoffs_thread ON handoffs(thread_id, created_at);
CREATE INDEX IF NOT EXISTS thread_sessions_thread ON thread_sessions(thread_id, ordinal);
