-- hub-helper schema v1. See BUILD-PLAN.md section 2. Timestamps are ISO-8601 UTC text.

CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ── Boards and cards ─────────────────────────────────────────────────────────
CREATE TABLE boards (
  id                       TEXT PRIMARY KEY,
  name                     TEXT NOT NULL,
  folder                   TEXT NOT NULL,
  card_prefix              TEXT NOT NULL UNIQUE,
  next_card_number         INTEGER NOT NULL DEFAULT 1,
  instructions             TEXT NOT NULL DEFAULT '',
  context_paths_json       TEXT NOT NULL DEFAULT '[]',
  approvable_scripts_json  TEXT NOT NULL DEFAULT '[]',  -- upload scripts Codex may ask to run (D2)
  max_workers              INTEGER NOT NULL DEFAULT 2 CHECK (max_workers BETWEEN 1 AND 8),
  gate_before_push         INTEGER NOT NULL DEFAULT 1,
  gate_before_external     INTEGER NOT NULL DEFAULT 1,
  auto_build_after_spec    INTEGER NOT NULL DEFAULT 0,
  remember_decisions       INTEGER NOT NULL DEFAULT 1,
  on_plan_limit            TEXT NOT NULL DEFAULT 'pause' CHECK (on_plan_limit IN ('pause','other_agent')),
  orchestrator_thread_id   TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT
);

CREATE TABLE board_roles (
  board_id           TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  role               TEXT NOT NULL CHECK (role IN ('orchestrator','spec','build','review','research')),
  agent              TEXT NOT NULL CHECK (agent IN ('claude','codex')),
  model              TEXT NOT NULL,
  effort             TEXT,
  permission_mode    TEXT NOT NULL,
  allowed_tools_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (board_id, role)
);

CREATE TABLE board_decisions (
  id             INTEGER PRIMARY KEY,
  board_id       TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  text           TEXT NOT NULL,
  source_card_id TEXT,
  created_at     TEXT NOT NULL
);

CREATE TABLE cards (
  id                TEXT PRIMARY KEY,
  board_id          TEXT NOT NULL REFERENCES boards(id),
  key               TEXT NOT NULL UNIQUE,
  title             TEXT NOT NULL,
  body_md           TEXT NOT NULL DEFAULT '',
  "column"          TEXT NOT NULL CHECK ("column" IN ('draft','ready','picked_up','needs_you','done')),
  position          REAL NOT NULL,
  pipeline_json     TEXT NOT NULL DEFAULT '["build"]',
  stage_index       INTEGER NOT NULL DEFAULT 0,
  thread_id         TEXT,
  needs_you_reason  TEXT CHECK (needs_you_reason IN ('approval','review','question','error','plan_limit')),
  branch            TEXT,
  created_by        TEXT NOT NULL CHECK (created_by IN ('user','orchestrator','dot')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, done_at TEXT
);
CREATE INDEX cards_board_column ON cards (board_id, "column", position);

CREATE TABLE card_deps (
  card_id    TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  depends_on TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  PRIMARY KEY (card_id, depends_on)
);

CREATE TABLE card_events (
  id          INTEGER PRIMARY KEY,
  card_id     TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  at          TEXT NOT NULL,
  actor       TEXT NOT NULL CHECK (actor IN ('user','orchestrator','worker','helper')),
  kind        TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}'
);

-- ── Threads: one conversation = one or more linked CloudCLI sessions ──────────
CREATE TABLE threads (
  id                TEXT PRIMARY KEY,
  kind              TEXT NOT NULL CHECK (kind IN ('chat','worker','orchestrator','dot')),
  title             TEXT NOT NULL,
  folder            TEXT NOT NULL,
  card_id           TEXT REFERENCES cards(id),
  active_session_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT
);

CREATE TABLE handoffs (
  id              TEXT PRIMARY KEY,
  thread_id       TEXT NOT NULL REFERENCES threads(id),
  from_session_id TEXT NOT NULL,
  to_session_id   TEXT,
  direction       TEXT NOT NULL CHECK (direction IN ('forward','return')),
  summary_md      TEXT NOT NULL DEFAULT '',
  edited_by_user  INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL CHECK (status IN ('drafting','ready','sent','discarded','failed')),
  created_at TEXT NOT NULL, sent_at TEXT
);

CREATE TABLE thread_sessions (
  id                      TEXT PRIMARY KEY,
  thread_id               TEXT NOT NULL REFERENCES threads(id),
  ordinal                 INTEGER NOT NULL,
  cloudcli_session_id     TEXT NOT NULL UNIQUE,
  agent                   TEXT NOT NULL CHECK (agent IN ('claude','codex')),
  role                    TEXT,
  model TEXT, effort TEXT, permission_mode TEXT,
  allowed_tools_json      TEXT NOT NULL DEFAULT '[]',
  started_from_handoff_id TEXT REFERENCES handoffs(id),
  hub_ref                 TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL, last_active_at TEXT,
  UNIQUE (thread_id, ordinal)
);

CREATE TABLE dispatches (
  id                TEXT PRIMARY KEY,
  card_id           TEXT NOT NULL REFERENCES cards(id),
  stage_index       INTEGER NOT NULL,
  attempt           INTEGER NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('claimed','started','finished','failed','abandoned')),
  thread_session_id TEXT REFERENCES thread_sessions(id),
  error             TEXT,
  claimed_at TEXT NOT NULL, started_at TEXT, finished_at TEXT,
  UNIQUE (card_id, stage_index, attempt)
);

-- ── Approvals, one-shot grants, inbox ────────────────────────────────────────
CREATE TABLE approvals (
  id                  TEXT PRIMARY KEY,
  cloudcli_session_id TEXT NOT NULL,
  thread_session_id   TEXT REFERENCES thread_sessions(id),
  card_id             TEXT REFERENCES cards(id),
  agent               TEXT NOT NULL CHECK (agent IN ('claude','codex')),
  source              TEXT NOT NULL CHECK (source IN ('live_prompt','agent_request')),
  cloudcli_request_id TEXT UNIQUE,
  tool_name           TEXT NOT NULL,
  input_json          TEXT NOT NULL,
  action_hash         TEXT NOT NULL,            -- sha256 of the tool's identifying input (approvals/action.ts)
  summary             TEXT NOT NULL,
  reason              TEXT,
  interruptible       INTEGER NOT NULL,         -- 1 for hub-started sessions; 0 = ping only (D9)
  status              TEXT NOT NULL CHECK (status IN
                        ('live','interrupting','waiting','resuming','done','rejected','expired','cancelled')),
  received_at         TEXT NOT NULL,            -- CloudCLI's own receivedAt for live prompts
  timeout_at          TEXT,
  decision            TEXT CHECK (decision IN ('allow','deny')),
  decided_via         TEXT CHECK (decided_via IN ('desktop','phone','cloudcli','telegram','api')),
  feedback            TEXT,
  result_json         TEXT,                     -- output of a hub-run action (Codex)
  created_at TEXT NOT NULL, interrupted_at TEXT, decided_at TEXT, finished_at TEXT
);
CREATE INDEX approvals_open ON approvals (status)
  WHERE status IN ('live','interrupting','waiting','resuming');
CREATE INDEX approvals_session ON approvals (cloudcli_session_id, status);

CREATE TABLE grants (
  id                  TEXT PRIMARY KEY,
  approval_id         TEXT NOT NULL UNIQUE REFERENCES approvals(id),
  cloudcli_session_id TEXT NOT NULL,
  tool_name           TEXT NOT NULL,
  action_hash         TEXT NOT NULL,
  expires_at          TEXT NOT NULL,
  consumed_at         TEXT,
  consumed_request_id TEXT
);
CREATE INDEX grants_open ON grants (cloudcli_session_id) WHERE consumed_at IS NULL;

CREATE TABLE inbox_items (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('approval','review','question','error')),
  category      TEXT NOT NULL DEFAULT 'other',
  approval_id   TEXT UNIQUE REFERENCES approvals(id),
  card_id       TEXT REFERENCES cards(id),
  thread_id     TEXT REFERENCES threads(id),
  cloudcli_session_id TEXT,
  title         TEXT NOT NULL,
  subtitle      TEXT,
  body_md       TEXT,
  steps_json    TEXT NOT NULL DEFAULT '[]',
  primary_label TEXT,
  status        TEXT NOT NULL CHECK (status IN ('open','snoozed','resolved')),
  snoozed_until TEXT,
  resolution    TEXT CHECK (resolution IN ('approved','sent_back','dismissed','superseded')),
  feedback      TEXT,
  created_at TEXT NOT NULL, resolved_at TEXT
);
CREATE INDEX inbox_open ON inbox_items (status, created_at);

CREATE TABLE inbox_media (
  id          TEXT PRIMARY KEY,
  item_id     TEXT NOT NULL REFERENCES inbox_items(id) ON DELETE CASCADE,
  ordinal     INTEGER NOT NULL,
  root        TEXT NOT NULL,                     -- realpath the file must stay inside
  path        TEXT NOT NULL,                     -- realpath at registration
  mime        TEXT NOT NULL,
  bytes       INTEGER NOT NULL,
  duration_ms INTEGER, width INTEGER, height INTEGER,
  peaks_path  TEXT
);

-- ── Notifications, schedules, usage ──────────────────────────────────────────
CREATE TABLE notifications (
  id                  TEXT PRIMARY KEY,
  channel             TEXT NOT NULL CHECK (channel IN ('telegram')),
  target_kind         TEXT NOT NULL,
  target_id           TEXT NOT NULL,
  dedupe_key          TEXT NOT NULL UNIQUE,
  status              TEXT NOT NULL CHECK (status IN ('sent','failed')),
  provider_message_id TEXT,
  error               TEXT,
  created_at          TEXT NOT NULL
);

CREATE TABLE schedules (
  id              TEXT PRIMARY KEY,
  thread_id       TEXT NOT NULL REFERENCES threads(id),
  text            TEXT NOT NULL,
  due_at          TEXT NOT NULL,
  recurrence_json TEXT,
  quiet_until     TEXT,
  status          TEXT NOT NULL CHECK (status IN ('pending','fired','cancelled','failed')),
  created_by      TEXT NOT NULL CHECK (created_by IN ('user','dot','orchestrator')),
  created_at TEXT NOT NULL, fired_at TEXT
);

CREATE TABLE usage_snapshots (
  id           TEXT PRIMARY KEY,
  source       TEXT NOT NULL CHECK (source IN ('claude_plan','codex_plan')),
  ok           INTEGER NOT NULL,
  payload_json TEXT,
  error        TEXT,
  captured_at  TEXT NOT NULL
);

CREATE TABLE session_usage (
  cloudcli_session_id TEXT PRIMARY KEY,
  agent               TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  updated_at          TEXT NOT NULL
);
