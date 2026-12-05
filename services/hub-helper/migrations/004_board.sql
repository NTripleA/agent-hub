-- M4: board and orchestrator (BUILD-PLAN.md section 6; section 7, M4).

-- When the current stage started (running timers) and the latest report, shown on the card.
ALTER TABLE cards ADD COLUMN stage_started_at TEXT;
ALTER TABLE cards ADD COLUMN last_summary TEXT;
-- Why a card is in Needs you, in words ("No report at the end of the turn", the error text…).
ALTER TABLE cards ADD COLUMN needs_you_detail TEXT;

-- Which board role a worker session plays (spec, build, review, research, orchestrator).
-- thread_sessions.role exists since 001; allowed_tools_json carries the role's "Board rules" allowlist.

-- Reviews the dispatcher files itself: approving them moves the card instead of messaging the agent.
ALTER TABLE inbox_items ADD COLUMN purpose TEXT CHECK (purpose IN ('spec_review', 'stage_review'));

-- The dispatcher's bookkeeping per attempt: the last report it acted on, and whether it nudged a turn that ended unreported.
ALTER TABLE dispatches ADD COLUMN last_report_event_id INTEGER;
ALTER TABLE dispatches ADD COLUMN nudges INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS dispatches_open ON dispatches (status) WHERE status IN ('claimed', 'started');
CREATE INDEX IF NOT EXISTS card_events_card ON card_events (card_id, at);
CREATE INDEX IF NOT EXISTS threads_card ON threads (card_id);
