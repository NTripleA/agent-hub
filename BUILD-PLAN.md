# Agent Hub build plan

Status: **approved 2026-12-02 with changes**, which are folded in below and listed in section 10.

Inputs: the design files (`*.dc.html`, 7 screens, kept in a private repo), the API spike notes ("the spike", private),
the architecture notes (private). Upstream has 4 commits since the spike (`de4c768b..64d2c973`); none touch
runtimes, permissions or file serving, so the spike results still hold.

## 1. Shape of the system

```
 desktop browser ─┐                        ┌──────────── hub-helper :3100 (127.0.0.1) ────────────┐
                  ├─ HTTPS (tailscale ──►  │ static hub-ui · REST /api · WS /api/events · /mcp     │
 phone (tailnet) ─┘   serve, never funnel) │ SQLite ~/.agent-hub/hub.db                            │
                                           │ approval interceptor · dispatcher · Telegram · media  │
                                           └──────┬─────────────────────────────┬──────────────────┘
                                   REST + one WS  │ (JWT, server side only)     │ MCP over HTTP (bearer)
                                                  ▼                             │
                                   CloudCLI :3001 (127.0.0.1, unchanged ────────┘◄── Claude / Codex
                                   except the Codex stop fix)                        sessions call hub tools
```

**The browser only talks to hub-helper.** It never holds a CloudCLI token.

- A CloudCLI token is a shell on this Mac, it lasts 7 days and logout doesn't revoke it (spike section 12). Keeping it server-side means a
  lost phone or a malicious page never gets one.
- hub-helper has to hold a CloudCLI WebSocket anyway to see permission prompts for every session.
- It gives the UI one origin, one port, one auth story and one `tailscale serve` rule.

### Who calls what

| Caller → callee | Transport | Used for |
|---|---|---|
| hub-ui → hub-helper | REST `/api/*`, WS `/api/events` | Everything the UI does |
| hub-helper → CloudCLI | REST | History, sessions, models, capabilities, token usage, running list, scheduled messages, assets |
| hub-helper → CloudCLI | One WS `/ws` | `chat.send` / `abort` / `subscribe` / `permission-response`, plus the live event stream |
| agents → hub-helper | MCP over HTTP at `/mcp` | Report results, request reviews, Codex approvals, board tools, Dot tools |
| hub-helper → Telegram | HTTPS `sendMessage` (outbound only) | Pings |
| hub-helper → Claude SDK / Codex files | Local | Plan limits (best-effort) |

The CloudCLI passthrough is an **allowlist**, not an open proxy. The phone can't reach the shell, file writes, plugin install or MCP config.

### Calls hub-helper makes to CloudCLI (all tested in the spike)

- Sessions:
  - list: `GET /api/providers/sessions/recent`, `GET /api/projects`
  - read and inspect: `GET …/sessions/:id`, `…/messages`, `…/token-usage`, `GET …/sessions/running`
  - create: `POST /api/providers/sessions`
- Choices:
  - `GET /api/providers/:p/models`, `GET /api/providers/capabilities`, `POST …/:p/sessions/:id/active-model`
  - `chat.send` options: `{model, effort, permissionMode, enforcePermissionMode: true, toolsSettings}`
- Runs: `chat.send`, `chat.abort`, `chat.subscribe`, `chat.permission-response`.
- Extras: `POST …/sessions/:id/clear-context` (Claude only), `/api/scheduled-messages`, `/api/assets/files`.

Rules learned in the spike, enforced in one place (`services/hub-helper/src/cloudcli/`):

- **Always send `enforcePermissionMode: true`.** Otherwise `default` after `plan` stays in plan mode.
- **Never use Claude's own `auto` or `bypassPermissions` for workers.** They skip the permission callback, so nothing could be gated.
  The UI calls this mode **"Board rules"** (the design's "Auto mode" label is renamed): Claude `default` plus a per-board allowlist
  (`toolsSettings.allowedTools`); Codex `acceptEdits`.
- `realpath()` every folder. `/tmp` and `/private/tmp` became two projects.
- Don't send while `/running` shows `background: true`. That stops the task and produces an early `complete`. Keep rendering events that
  arrive after `complete`.
- Codex `complete` has no `success` on good runs. A missing value counts as ok; an `error` event is the failure signal.
- Token meter:
  - Claude `used` is the current context. Show it as is.
  - Codex `used` is a running total for the session. Show "— context" plus the total in a tooltip.
- Text arrives in whole blocks, not word by word. The UI shows tool events live and a "writing…" state between blocks. Word-by-word
  streaming would need a core patch, which is excluded.

### Auth on hub-helper

- It binds to `127.0.0.1:3100`. The phone reaches it only through `tailscale serve` (tailnet-only HTTPS). **Never `tailscale funnel`.**
- Who counts as the owner:
  - a loopback request without Tailscale headers (the desktop);
  - a request through `tailscale serve` whose `Tailscale-User-Login` equals the configured owner login.
- Cross-site protection, because CloudCLI showed `CORS: *` and an open WS origin:
  - no CORS headers at all;
  - a strict `Origin` check on every mutation and on the WS upgrade;
  - mutations require a custom `X-Hub: 1` header (forces a preflight that fails cross-site);
  - the session cookie is `SameSite=Strict; HttpOnly`.
- `/mcp` takes a bearer token (in hub-helper's `.env`), stored only in the agents' MCP config.
- Without these checks, any website open in your browser could approve actions.

### Hosting the UI

- **Production:** `next build` with `output: 'export'`, served by hub-helper as static files. One origin and one port.
- **Development:** `next dev` on :3000, rewrites `/api/*` to :3100, and the WS connects to :3100 (its Origin allowlist includes :3000).
- Static export means no server components that fetch data and no Next route handlers. All data comes from hub-helper. Fonts (Inter,
  JetBrains Mono) are self-hosted through `next/font`, so nothing loads from Google at runtime.

## 2. SQLite schema (hub-helper)

- File: `~/.agent-hub/hub.db` (outside every repo). Engine: `better-sqlite3`, WAL, `foreign_keys=ON`.
- Migrations: numbered `.sql` files, forward-only, applied in a transaction at startup.
- Timestamps are ISO-8601 UTC text. IDs are UUIDv7 text unless noted.

```sql
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);

CREATE TABLE settings (                -- approval.timeout_minutes=15, telegram.*, chats.import_roots, dot.folder, owner.tailscale_login …
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ── Threads: one conversation = one or more linked CloudCLI sessions ───────────────────────────
CREATE TABLE threads (
  id                TEXT PRIMARY KEY,
  kind              TEXT NOT NULL CHECK (kind IN ('chat','worker','orchestrator','dot')),
  title             TEXT NOT NULL,
  folder            TEXT NOT NULL,                     -- realpath
  card_id           TEXT REFERENCES cards(id),
  active_session_id TEXT REFERENCES thread_sessions(id),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT
);

CREATE TABLE thread_sessions (
  id                      TEXT PRIMARY KEY,
  thread_id               TEXT NOT NULL REFERENCES threads(id),
  ordinal                 INTEGER NOT NULL,            -- "Session 2 of 2"
  cloudcli_session_id     TEXT NOT NULL UNIQUE,        -- CloudCLI app session id
  agent                   TEXT NOT NULL CHECK (agent IN ('claude','codex')),
  role                    TEXT,                        -- spec | build | review | research | NULL for chats
  model TEXT, effort TEXT, permission_mode TEXT,
  allowed_tools_json      TEXT NOT NULL DEFAULT '[]',
  started_from_handoff_id TEXT REFERENCES handoffs(id),
  hub_ref                 TEXT NOT NULL UNIQUE,        -- random; the agent passes it to MCP tools so calls map to this session
  created_at TEXT NOT NULL, last_active_at TEXT,
  UNIQUE (thread_id, ordinal)
);
-- A session found in Chats becomes a thread lazily: on first send, handoff or approval through the hub.

CREATE TABLE handoffs (
  id              TEXT PRIMARY KEY,
  thread_id       TEXT NOT NULL REFERENCES threads(id),
  from_session_id TEXT NOT NULL REFERENCES thread_sessions(id),
  to_session_id   TEXT REFERENCES thread_sessions(id), -- set when sent
  direction       TEXT NOT NULL CHECK (direction IN ('forward','return')),
  summary_md      TEXT NOT NULL DEFAULT '',
  edited_by_user  INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL CHECK (status IN ('drafting','ready','sent','discarded','failed')),
  created_at TEXT NOT NULL, sent_at TEXT
);

-- ── Boards and cards ───────────────────────────────────────────────────────────────────────────
CREATE TABLE boards (
  id                     TEXT PRIMARY KEY,
  name                   TEXT NOT NULL,
  folder                 TEXT NOT NULL,                -- realpath working folder
  card_prefix            TEXT NOT NULL UNIQUE,         -- 'AH'
  next_card_number       INTEGER NOT NULL DEFAULT 1,
  instructions           TEXT NOT NULL DEFAULT '',
  context_paths_json     TEXT NOT NULL DEFAULT '[]',   -- "always loaded" files
  max_workers            INTEGER NOT NULL DEFAULT 2 CHECK (max_workers BETWEEN 1 AND 8),
  gate_before_push       INTEGER NOT NULL DEFAULT 1,
  gate_before_external   INTEGER NOT NULL DEFAULT 1,
  auto_build_after_spec  INTEGER NOT NULL DEFAULT 0,
  remember_decisions     INTEGER NOT NULL DEFAULT 1,
  on_plan_limit          TEXT NOT NULL DEFAULT 'pause' CHECK (on_plan_limit IN ('pause','other_agent')),
  orchestrator_thread_id TEXT REFERENCES threads(id),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT
);

CREATE TABLE board_roles (
  board_id           TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  role               TEXT NOT NULL CHECK (role IN ('orchestrator','spec','build','review','research')),
  agent              TEXT NOT NULL CHECK (agent IN ('claude','codex')),
  model              TEXT NOT NULL,
  effort             TEXT,
  permission_mode    TEXT NOT NULL,                    -- validated against CloudCLI capabilities
  allowed_tools_json TEXT NOT NULL DEFAULT '[]',       -- Claude allowlist; git push / gh pr never on it
  PRIMARY KEY (board_id, role)
);

CREATE TABLE board_decisions (                         -- "Remember decisions I make on this board"
  id             INTEGER PRIMARY KEY,
  board_id       TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  text           TEXT NOT NULL,
  source_card_id TEXT REFERENCES cards(id),
  created_at     TEXT NOT NULL
);

CREATE TABLE cards (
  id                TEXT PRIMARY KEY,
  board_id          TEXT NOT NULL REFERENCES boards(id),
  key               TEXT NOT NULL UNIQUE,              -- 'AH-012'
  title             TEXT NOT NULL,
  body_md           TEXT NOT NULL DEFAULT '',
  column            TEXT NOT NULL CHECK (column IN ('draft','ready','picked_up','needs_you','done')),
  position          REAL NOT NULL,
  pipeline_json     TEXT NOT NULL DEFAULT '["build"]', -- e.g. ["spec","build","review"]
  stage_index       INTEGER NOT NULL DEFAULT 0,
  thread_id         TEXT REFERENCES threads(id),
  needs_you_reason  TEXT CHECK (needs_you_reason IN ('approval','review','question','error','plan_limit')),
  branch            TEXT,
  created_by        TEXT NOT NULL CHECK (created_by IN ('user','orchestrator','dot')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, done_at TEXT
);
CREATE INDEX cards_board_column ON cards (board_id, column, position);

CREATE TABLE card_deps (                               -- "waits on AH-012"
  card_id    TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  depends_on TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  PRIMARY KEY (card_id, depends_on)
);

CREATE TABLE card_events (                             -- timeline: "Moved AH-010 · Needs you → Ready"
  id          INTEGER PRIMARY KEY,
  card_id     TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  at          TEXT NOT NULL,
  actor       TEXT NOT NULL CHECK (actor IN ('user','orchestrator','worker','helper')),
  kind        TEXT NOT NULL,                           -- moved | assigned | reported | approval | handoff | error
  detail_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE dispatches (                              -- idempotent worker spawn; a restart never spawns twice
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

-- ── Approvals, one-shot grants, inbox ─────────────────────────────────────────────────────────
CREATE TABLE approvals (
  id                  TEXT PRIMARY KEY,
  cloudcli_session_id TEXT NOT NULL,
  thread_session_id   TEXT REFERENCES thread_sessions(id), -- NULL for sessions not started by the hub
  card_id             TEXT REFERENCES cards(id),
  agent               TEXT NOT NULL CHECK (agent IN ('claude','codex')),
  source              TEXT NOT NULL CHECK (source IN ('live_prompt','agent_request')),
  cloudcli_request_id TEXT,                            -- live prompt id (Claude)
  tool_name           TEXT NOT NULL,                   -- 'Bash', 'Write', … or 'shell' for Codex requests
  input_json          TEXT NOT NULL,                   -- exact input shown to you
  input_hash          TEXT NOT NULL,                   -- sha256 of canonical JSON (sorted keys)
  summary             TEXT NOT NULL,                   -- "npm install wavesurfer.js"
  reason              TEXT,                            -- the agent's why
  status              TEXT NOT NULL CHECK (status IN
                        ('live','interrupting','waiting','approved','resuming','done','rejected','expired','cancelled')),
  timeout_at          TEXT,                            -- live prompts: created_at + approval.timeout_minutes
  decided_via         TEXT CHECK (decided_via IN ('desktop','phone','cloudcli','telegram')),
  feedback            TEXT,
  created_at TEXT NOT NULL, interrupted_at TEXT, decided_at TEXT, finished_at TEXT
);
CREATE INDEX approvals_open ON approvals (status)
  WHERE status IN ('live','interrupting','waiting','approved','resuming');

CREATE TABLE grants (                                  -- "allow that exact action once"
  id                  TEXT PRIMARY KEY,
  approval_id         TEXT NOT NULL UNIQUE REFERENCES approvals(id),
  cloudcli_session_id TEXT NOT NULL,
  tool_name           TEXT NOT NULL,
  input_hash          TEXT NOT NULL,
  expires_at          TEXT NOT NULL,                   -- end of the resumed turn, or 30 min
  consumed_at         TEXT,
  consumed_request_id TEXT
);

CREATE TABLE inbox_items (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('approval','review','question','error')),
  category      TEXT NOT NULL DEFAULT 'other',         -- filter chips: media | listing | code | other
  approval_id   TEXT REFERENCES approvals(id),
  card_id       TEXT REFERENCES cards(id),
  thread_id     TEXT REFERENCES threads(id),
  title TEXT NOT NULL, subtitle TEXT, body_md TEXT,
  steps_json    TEXT NOT NULL DEFAULT '[]',            -- "What the agent did": [{ok|warn, text}]
  primary_label TEXT,                                  -- "Approve and upload"
  status        TEXT NOT NULL CHECK (status IN ('open','snoozed','resolved')),
  snoozed_until TEXT,
  resolution    TEXT CHECK (resolution IN ('approved','sent_back','dismissed','superseded')),
  feedback      TEXT,
  created_at TEXT NOT NULL, resolved_at TEXT
);
CREATE INDEX inbox_open ON inbox_items (status, created_at);

CREATE TABLE inbox_media (                             -- the ONLY files the media route serves
  id          TEXT PRIMARY KEY,
  item_id     TEXT NOT NULL REFERENCES inbox_items(id) ON DELETE CASCADE,
  ordinal     INTEGER NOT NULL,
  path        TEXT NOT NULL,                           -- realpath, must sit inside the thread's folder
  mime        TEXT NOT NULL,
  bytes       INTEGER NOT NULL,
  duration_ms INTEGER, width INTEGER, height INTEGER,
  peaks_path  TEXT                                     -- cached waveform peaks (JSON) under ~/.agent-hub/peaks
);

-- ── Notifications, schedules, usage ───────────────────────────────────────────────────────────
CREATE TABLE notifications (                           -- dedupe + audit for Telegram
  id                  TEXT PRIMARY KEY,
  channel             TEXT NOT NULL CHECK (channel IN ('telegram')),
  target_kind         TEXT NOT NULL,                   -- approval | inbox_item | card
  target_id           TEXT NOT NULL,
  dedupe_key          TEXT NOT NULL UNIQUE,
  status              TEXT NOT NULL CHECK (status IN ('sent','failed')),
  provider_message_id TEXT, error TEXT,
  created_at          TEXT NOT NULL
);

CREATE TABLE schedules (                               -- Dot reminders and board checks
  id              TEXT PRIMARY KEY,
  thread_id       TEXT NOT NULL REFERENCES threads(id),
  text            TEXT NOT NULL,
  due_at          TEXT NOT NULL,
  recurrence_json TEXT,                                -- NULL = once
  quiet_until     TEXT,                                -- "won't nudge before 8 PM"
  status          TEXT NOT NULL CHECK (status IN ('pending','fired','cancelled','failed')),
  created_by      TEXT NOT NULL CHECK (created_by IN ('user','dot','orchestrator')),
  created_at TEXT NOT NULL, fired_at TEXT
);

CREATE TABLE usage_snapshots (                         -- plan limits, best-effort
  id          TEXT PRIMARY KEY,
  source      TEXT NOT NULL CHECK (source IN ('claude_plan','codex_plan')),
  ok          INTEGER NOT NULL,
  payload_json TEXT, error TEXT,
  captured_at TEXT NOT NULL
);

CREATE TABLE session_usage (                           -- for "where it went", per board
  cloudcli_session_id TEXT PRIMARY KEY,
  agent               TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  updated_at          TEXT NOT NULL
);
```

CloudCLI stays the source of truth for transcripts, session titles and projects. hub-helper stores only ids that point into it.

## 3. hub-helper API

- Everything is under `/api` and returns JSON, with `{ error: { code, message } }` on failure.
- Mutations need `X-Hub: 1` and a same-origin `Origin`.
- Inputs are validated with zod. The same schemas generate the TypeScript types `hub-ui` imports from `services/hub-helper/src/contract.ts`.

### REST

| Area | Endpoint | Notes |
|---|---|---|
| Meta | `GET /api/health` | Also reports CloudCLI reachability and Telegram config |
| | `GET /api/catalog` | Agents, models, effort levels, permission modes (from CloudCLI), plus which plan bills each agent |
| Chats | `GET /api/folders?q=` | Sessions grouped by realpath folder. Each folder is tagged `repo` (has `.git`), `folder`, or `loose` (the hub's no-folder area). Filtered by import roots |
| | `POST /api/threads` | `{folder, agent, model, effort, permissionMode, message}` → CloudCLI session + thread, sends the first message |
| | `POST /api/threads/adopt` | `{cloudcliSessionId}` → wraps an existing session in a thread |
| | `GET /api/threads/:id` | Thread, linked sessions, handoffs, approvals (for timeline markers) |
| | `GET /api/threads/:id/sessions/:sid/messages?offset&limit` | Passthrough to CloudCLI history |
| | `POST /api/threads/:id/messages` | `{content, attachments?}` → `chat.send` on the active session with the stored selection. 409 while busy or while background work runs (`?force=1` after a confirm) |
| | `POST /api/threads/:id/stop` | `chat.abort` |
| | `PUT /api/threads/:id/selection` | `{model, effort, permissionMode}` (same agent) |
| | `POST /api/threads/:id/clear-context` | Claude only |
| | `POST /api/threads/:id/scheduled-messages` | `{content, at}` → CloudCLI scheduled messages |
| | `POST /api/threads/:id/attachments` | Multipart → CloudCLI `/api/assets/files` |
| Handoff | `POST /api/threads/:id/handoffs` | `{toAgent, model, effort, permissionMode}` → asks the outgoing agent for a summary; returns `{handoffId}` in status `drafting` |
| | `PUT /api/handoffs/:id` | `{summary_md}`: "Edit before sending" |
| | `POST /api/handoffs/:id/send` | Forward: new linked session with the summary as its first message. Return: resumes the earlier session with the summary as its next message |
| Inbox | `GET /api/inbox?status=open&category=` | With counts per category |
| | `GET /api/inbox/:id` | Item, approval (exact tool input), media list |
| | `POST /api/inbox/:id/approve` | `{feedback?}` |
| | `POST /api/inbox/:id/send-back` | `{feedback}` → resumes the same session with your feedback; nothing is approved |
| | `POST /api/inbox/:id/snooze` | `{until}` |
| | `POST /api/approvals/:id/answer` | `{allow, message?}` while the prompt is still live (before the timeout) |
| Media | `GET /api/media/:id` | Serves only files registered on an inbox item. `Range` → 206 with `Content-Range`; `HEAD`; 416 when out of range; `Content-Length` and `Accept-Ranges` always set |
| | `GET /api/media/:id/peaks` | Waveform peaks, computed once with `ffmpeg` and cached |
| Board | `GET/POST /api/boards` | |
| | `GET/PATCH /api/boards/:id` | Settings, roles, gates, limits |
| | `GET /api/boards/:id/cards` | |
| | `POST /api/boards/:id/cards` | |
| | `PATCH /api/cards/:id` | Title, body, pipeline, deps, column, position. Moving to `ready` triggers the dispatcher |
| | `GET /api/cards/:id/events` | |
| | `GET /api/boards/:id/decisions` | List remembered decisions |
| | `DELETE /api/boards/:id/decisions/:id` | Forget one |
| Dot | `GET /api/dot` | Thread id, status line, watched boards, next check, Needs you / Working / Scheduled / Done today |
| | `GET /api/schedules` | |
| | `DELETE /api/schedules/:id` | |
| Usage | `GET /api/usage?period=week\|month` | Plans: `{status: ok\|stale\|unavailable, asOf, windows[]}`. Shares per board are labelled as estimates |
| Settings | `GET/PATCH /api/settings` | Approval timeout, Telegram (on/off, detail level), import roots, Dot folder |
| | `POST /api/settings/telegram/test` | |

### WebSocket `/api/events`

- Client to server:
  - `{type:'subscribe', sessions:[cloudcliSessionId]}` and `unsubscribe` (live chat streams)
  - `{type:'subscribe', topics:['inbox','board:<id>','running']}`
- Server to client:
  - `session.event`: CloudCLI's normalized event, passed through with its `seq`
  - `running.changed`
  - `approval.changed`
  - `inbox.changed` (with counts, for the nav badge)
  - `card.changed`
  - `thread.changed`
  - `handoff.changed`
  - `usage.changed`
- Reconnects resume with `lastSeq` per session, the same way CloudCLI's own client does.

### MCP tools at `/mcp` (agents → hub-helper)

Every tool takes `hub_ref`, which hub-helper puts in each hub session's first message. It maps the call to a session and card.
Calls with an unknown `hub_ref` are refused.

How the tools reach a session is decided in M1 (D1): per session or per project if possible. If global registration is the only way,
every tool is a no-op outside hub sessions. In practice that means it answers "not a hub session" and has no side effect.

| Tool | Who | Effect |
|---|---|---|
| `report_result({status: done\|blocked\|needs_review, summary, outputs?})` | Workers | Advances or parks the card |
| `request_review({title, category, steps, files, primary_label})` | Workers | Creates a review inbox item with media; the agent then ends its turn |
| `ask_user({question})` | Workers, orchestrator | Question inbox item; the card goes to Needs you |
| `request_approval({action, command, reason})` | Codex | Records a pause point (Codex can't prompt live) |
| `request_approval` (cont.) | Codex | Refused unless the command matches an approvable type (D2) |
| `list_cards`, `get_card`, `create_card`, `update_card`, `move_card`, `remember_decision` | Orchestrator, Dot | Board tools |
| `schedule_reminder`, `list_inbox`, `board_status` | Dot | |

## 4. The approval flow

The setting `approval.timeout_minutes` defaults to 15. CloudCLI's own timeout is set far above it (`CLAUDE_TOOL_APPROVAL_TIMEOUT_MS=7200000`,
in CloudCLI's `.env` since 2026-12-02 and confirmed live: a prompt was still pending after 75 s).

**The 15-minute interrupt always fires before CloudCLI's 2-hour timeout.** These rules are enforced in code and tested in M1:

1. **Same clock.** `timeout_at` is computed from CloudCLI's own `receivedAt` for the prompt (from `chat.subscribe`'s
   `pendingPermissions`), not from when hub-helper heard about it. A prompt hub-helper learns about late, after a reconnect or its own
   restart, gets no extra time.
2. **Timers survive restarts.** `timeout_at` is stored in SQLite, and a sweep runs every 15 s besides the in-memory timer. On startup, any
   overdue `live` approval is interrupted immediately.
3. **A safety margin is enforced.**
   - At startup, hub-helper reads `CLAUDE_TOOL_APPROVAL_TIMEOUT_MS` from CloudCLI's `.env`. It **refuses to start** if the value is
     missing or under 60 minutes.
   - Settings rejects an approval timeout above CloudCLI's value minus 30 minutes, so 90 minutes at most today.
4. **A stale config is reported.** CloudCLI reads `.env` only when it starts. If `.env` is newer than the running server (start time from
   `~/.cloudcli/local-server.json`), `/api/health` and Settings say "restart CloudCLI to apply".
5. **The one case it can't cover:** hub-helper is down for the whole 2 hours. CloudCLI then denies the action, which is the safe failure.
   The launchd agent with `KeepAlive` (M2, D8) restarts hub-helper, so that case needs it to keep crashing.

### Claude (live prompts)

1. A worker asks to run something. CloudCLI emits `permission_request`.
   - hub-helper sees it: it subscribes to every running session, re-checking `/running` every 3 s.
   - It creates an approval (`live`) and an inbox item, pushes `approval.changed`, and sends a Telegram ping.
2. **Answered within the window** (desktop, phone, or CloudCLI's own UI):
   - hub-helper sends `chat.permission-response`, or sees `permission_resolved`.
   - The approval is `done`. A deny with a message is a normal deny you chose.
3. **No answer by `timeout_at`:**
   - hub-helper sends `chat.abort` (status `interrupting`, then `waiting`). It does not deny.
   - The card moves to Needs you, and the timeline records "paused, card moved to Needs you".
   - Aborting cancels the pending callback, so the turn ends without the tool running.
4. **You approve later:**
   - hub-helper creates a grant `{session, tool_name, input_hash}`.
   - It sends to the **same session**: "Approved: `<summary>`. Continue where you stopped. This exact action is allowed once."
   - When the resumed turn emits a `permission_request` with the same tool and an identical canonical input, hub-helper answers it
     `allow` automatically and marks the grant consumed.
   - If the agent asks for something different, that's a new live prompt and the cycle repeats. Nothing broader is ever allowed.
   - The grant expires when that turn completes.
5. **Send back with feedback:** the same session gets your feedback as its next message. No grant.
6. **CloudCLI restarted mid-prompt:** pending prompts live only in CloudCLI's memory. After reconnecting, a `live` approval that's no longer in
   `pendingPermissions` becomes `waiting`, exactly as if it had been interrupted, and step 4 still works.

### Codex (no live prompts, so it always pauses)

1. Codex workers run in `acceptEdits`: `workspace-write` sandbox, no network by default. To be verified on this machine in M1 (spike: a write
   outside the folder failed with `Operation not permitted`).
2. The worker preamble and board instructions say: before pushing, opening a PR, uploading or anything outside the folder, call
   `request_approval` and end the turn. The sandbox backs this up, since push and uploads need network.
3. `request_approval` records the approval (`waiting`) with the exact command and returns "Recorded as #id. End your turn now." When the turn
   completes, the card moves to Needs you and Telegram pings. There's no 15-minute wait, because nobody can answer live.
4. **On approve:** hub-helper runs the stored command itself, once, in the card's folder, outside the sandbox, as you.
   - Only **approvable types** are ever run: `git push`, `gh pr create`, and upload scripts registered per board (D2). Never arbitrary shell.
   - Commands are parsed into argv and run with `execFile`, never through a shell. Anything with shell operators, redirection, or
     substitution is refused at `request_approval` time, so you never see it as approvable.
   - The output (exit code, stdout/stderr, trimmed) goes to the **same session as its next message**: "Approved #id and run by the hub:
     … Continue."
   - Each approval runs at most once. A failed run is reported back, not retried.
5. Send back works as for Claude.

### Inbox reviews (deliverables, not tool prompts)

`request_review` → inbox item with media → you approve, send back or snooze → the same session resumes with "approved" or your feedback.
This is the "Listen, then Approve and upload" flow. The upload itself is a gated action, so it still goes through the approval path above.

## 5. Agent switch (linked sessions)

1. You pick another agent in the picker.
   - hub-helper asks the outgoing session for a handoff summary in a fixed template: Goal, Decided, Branch, Open questions, Files.
   - The thread must be idle. A Codex session can be asked too.
   - The reply is stored as a handoff (`ready`). Its text is taken from the turn's final `text` block.
2. The UI shows it with "Edit before sending".
3. On send: a new CloudCLI session in the same folder with the chosen agent, model, effort and mode. Its first message is the summary plus
   the thread's goal.
   - The timeline shows "Handed to Codex · new session from a handoff summary".
   - The thread's `active_session_id` moves.
4. **Switching back** resumes the earlier session (same CloudCLI id). Its next message is a return summary written by the agent you're
   leaving, so it learns what happened meanwhile.
5. Same-agent model or effort changes don't create a new session (spike section 8: a model switch keeps the thread).

## 6. Board and orchestrator

- **Workers never use Codex side questions or forks** unless the stop fix is extended to them. Those start Codex through
  `codex-app-server.client.ts` and the fork provider, not through the stop launcher, so stopping them can leave commands running. The
  dispatcher and the orchestrator tools don't call `chat.side_question` or `POST …/fork` for Codex sessions.
- **Dispatcher (in hub-helper), every 5 s and on events.** For each `ready` card whose deps are `done` and whose board has capacity:
  1. Claim `dispatches(card, stage, attempt)` in one transaction (unique key, so a restart can't spawn twice).
  2. Start the stage's role session with a worker preamble (hub_ref, card body, board instructions, remembered decisions, context paths,
     gate rules).
  3. Move the card to `picked_up`.
- **When the turn completes:**
  - `report_result` decides the next step: next stage, `done`, or Needs you.
  - A turn that ends with no report, an error, or a plan-limit error goes to Needs you with that reason.
  - Retries are capped (2) and never automatic for gated actions.
- **Orchestrator:** a Claude thread (kind `orchestrator`) in the board folder, with the board MCP tools. It reads instructions and context
  on every message. The Board screen's left panel is that thread.
- **Gates:**
  - Claude: `git push` and `gh pr` are never on a role's allowlist, so they always prompt. Same for uploads.
  - Codex: `request_approval` plus the sandbox.
- **"When a plan limit is hit":** "Pause the card and tell me", or "Switch to the other agent" (a handoff, section 5). "Switch that role to
  its API key" is **deferred**: CloudCLI runs every Claude session with its server environment, and per-run keys would need a core change.

## 7. Milestones

All work is on branches from `upstream/main`, in a separate worktree, so the checkout the running CloudCLI uses never switches branch:

- `fix/codex-stop-process-group`: M0 code only, kept clean so it can go upstream (asking before any push).
- `hub`: merges the M0 branch and holds `apps/hub-ui`, `services/hub-helper` and this file. One local commit (or a small series) per
  milestone. Conventional Commits, as husky requires.
- `apps/` and `services/` each get their own `package.json` and lockfile. The root `package.json` is untouched. All deps are local; nothing global.

Each milestone ends with: tests green, a short demo script you can run, and a commit. Live checks use a throwaway folder and Haiku /
`gpt-5.6-luna`, and stop every session they start.

### M0: Codex stop fix + approval timeout config

- **First measure.** Start a Codex turn running `python3 -c 'import time;time.sleep(60)'` and record the PID, PGID and SID of the CLI and the
  command.
  - Today the SDK spawns the CLI in CloudCLI's own process group (`@openai/codex-sdk` `spawn(..., {env, signal})`, not detached).
  - So "kill the group" as-is would kill CloudCLI.
- **Fix** (in `server/modules/providers/list/codex/`):
  - Start the CLI through a small launcher (`codexPathOverride`), used for both the bundled and the user CLI. The launcher spawns the real
    CLI `detached` (own process group) and forwards stdio.
  - On SIGTERM or abort it sends SIGTERM to `-pgid`, then SIGKILL after 3 s.
  - If the measurement shows Codex puts commands in their own group or session (its sandbox may), fall back to killing a snapshot of the
    descendant tree taken just before the abort.
  - `abortCodexSession` waits for the group to exit, up to 5 s.
- **Tests:**
  - A unit test with a fake CLI that spawns a grandchild `sleep`: after abort, neither is alive and the test runner survives.
  - The spike repro live: the command is gone within 3 s and `/running` is clear.
  - The full server suite. Two macOS path failures already exist in `codex-cli.test.ts`; they're unrelated.
- **Approval timeout:** documented in `services/hub-helper/README.md`. You add `CLAUDE_TOOL_APPROVAL_TIMEOUT_MS=7200000` to CloudCLI's
  `.env` yourself (I never commit `.env`).
- **Restart:** loading the fix and the timeout needs a CloudCLI restart from the `hub` build. **You do that**; I won't restart it.

### M1: hub-helper skeleton

- **Scaffold:** TypeScript, Fastify, `ws`, `better-sqlite3`, zod, `node:test` + tsx; `.env.example` in the service folder.
- **Database:** schema and migrations as in section 2.
- **CloudCLI client:**
  - JWT handling (D3, as approved):
    - CloudCLI's `.env` is read on each start, from a path hub-helper is configured with. Its `JWT_SECRET` is used if set; otherwise
      `DATABASE_PATH` is followed and `app_config.jwt_secret` is read **read-only**. The secret is never copied into hub-helper's config.
    - Tokens last 15 minutes. They're created only when a request needs one, held in memory, and replaced a minute before expiry.
    - They're never written to disk or logs: the logger redacts `authorization` and `token`, and WS URLs never carry `?token=` (the header
      is used instead).
    - **Startup self-test:** create a token and call `GET /api/auth/user`. On failure, exit with a clear error naming the step that failed:
      `.env` not found, database unreadable, secret missing, CloudCLI unreachable, or token rejected.
  - REST and WS with reconnect and `lastSeq` resume.
  - "Subscribe to everything running" loop.
  - The send rules from section 1.
- **Media route** with full `Range` support and the allowlist. Tests: 206, suffix ranges, 416, HEAD, symlink escape, path outside the
  folder, a file deleted after registration.
- **Approval interceptor:**
  - the state machine from section 4, timeout-driven interrupt, grants and auto-answer, restart recovery;
  - the Codex `request_approval` path, the approvable-type parser, and the run-and-report-back step;
  - tested against a fake CloudCLI WS server.
- **MCP endpoint** (HTTP, bearer) with the worker tools.
- **D1 check, before any registration:** can a hub-started session get the tool server without touching global config? Candidates:
  - Claude:
    - a `.mcp.json` in the session's folder, which the SDK may load via `settingSources: ['project']` (and may need
      `enabledMcpjsonServers` in that folder's `.claude/settings.local.json`);
    - CloudCLI's per-project scope (`projects[cwd].mcpServers`), which lives inside `~/.claude.json`.
  - Codex:
    - a project `.codex/config.toml`;
    - `-c mcp_servers.…` overrides (CloudCLI exposes neither today).
  - Each is tested with a throwaway folder. If only global works, register globally with the no-op behaviour above, and ask you first.
- **Codex and dependencies (check and proposal):** with `workspace-write` and network blocked, see what `npm install`, `pip install`
  and `cargo fetch` do in a throwaway folder: which fail, and with what error. Then propose one approach, likely one of:
  - a gated `install dependencies` approvable type that hub-helper runs (from the lockfile only);
  - a per-board setting that gives build workers network access;
  - a Claude spec stage that installs dependencies before Codex builds.
- **Telegram notifier:**
  - `sendMessage` with dedupe and backoff;
  - a setup helper that reads your chat id after you message the bot;
  - message detail per D4.
- **Owner auth and CSRF guards.**
- **Live smoke test** with the timeout set to 1 minute (throwaway folder, Haiku):
  1. a prompt;
  2. no answer;
  3. interrupt;
  4. approve through the API;
  5. the same session continues;
  6. the exact action is auto-allowed once;
  7. a second identical request prompts again.

### M2: Inbox, desktop and phone, end to end

- **hub-ui scaffold:** Next.js App Router, TypeScript, static export, CSS variables taken from the design tokens, self-hosted fonts.
- **App shell:** nav with Dot, Chats, Board, Inbox (live count), Usage, Settings. PRs, Schedules and Projects appear in the design but
  aren't in M0–M5; they're hidden until scoped.
- **Inbox (desktop):**
  - list with category filters and counts;
  - review pane: audio player with waveform from peaks, play/pause, scrubbing via `Range`, thumbnail, "What the agent did", optional
    feedback, Approve / Send back / Snooze, the approved status line;
  - approval pane: exact tool and input, Allow once / Send back.
- **Phone layout** (`InboxPhone`, below 900 px): the same data and a single column.
- **No-sleep setting** (Settings > Notifications, on by default once hub-helper runs as a service): hub-helper holds a
  `caffeinate -i` child while it runs, so idle sleep can't stop approvals. It doesn't stop a closed lid or low battery from sleeping.
  Settings shows the current state.
- hub-helper serves the static build. Doc for `tailscale serve` (D5).
- **Optional (D8):** run hub-helper as a `launchd` user agent so approvals keep working when no terminal is open.
- **End-to-end checks:**
  - Playwright as a local dev dependency, desktop and phone viewports: the M1 scenarios driven from the UI;
  - a review item with an mp3 that seeks;
  - a Codex request approved from the phone viewport.
- **Manual check:** real iOS Safari over Tailscale, play and seek the mp3.
- **Done-check includes:** with the Mac idle past its sleep timer and the screen locked, a phone approval still lands. Confirmed
  with `pmset -g assertions` showing hub-helper's assertion.

### M3: Chats

- **Folder list:** grouped by folder, repo / folder / loose badges, search, New chat, Rescan, "Choose folders" (import roots).
- **Thread view:**
  - history rendering (text, thinking, tool calls with results), live events, Stop;
  - session dividers and approval markers in the timeline.
- **Picker dialog:**
  - Agent: Claude Code, Codex. "Other CLI…" hidden.
  - Model list and effort levels: from CloudCLI's catalog.
  - "Billed to": read-only, from each provider's auth status.
  - Permissions: "Board rules" plus CloudCLI's other modes, mapped as in section 1.
- **Composer:**
  - token meter (per the rules above), clear context (Claude only), schedule message, attach file;
  - "Tab to change modes" cycles the hub's modes;
  - Enter / Shift+Enter.
- **Linked-session handoff:** section 5, including View summary / Edit before sending and switching back.
- **Guard:** warns before sending into a session with background work.

### M4: Board + orchestrator

- **Columns:** Draft, Ready, Picked up, Needs you, Done.
- **Card editing:** drag and drop, New card, pipeline badges ("spec Claude → build Codex"), deps ("waits on AH-012"), running timers.
- **Dispatcher**, worker preamble, `report_result` handling, retries, capacity.
- **Orchestrator thread** with the board tools; the board's chat panel; the timeline of moves.
- **Board settings:**
  - instructions, context files, remembered decisions;
  - roles table (agent, model, effort, billed-to), workers at once;
  - gates, "Start building as soon as I approve a spec";
  - plan-limit policy: pause or other agent.
- **Checks:**
  - two cards on a throwaway board: one Claude spec→build, one Codex build that hits the push gate;
  - kill and restart hub-helper mid-run: nothing spawns twice.

### M5: Dot, Settings, Usage

- **Dot:**
  - a long-lived Claude thread in its own folder (default `~/.agent-hub/dot`, outside every repo), with memory as plain files there;
  - board and inbox tools;
  - reminders through the `schedules` table, honoring quiet hours;
  - a morning check that summarizes overnight activity;
  - the "Dot's work" panel: Needs you, Working, Scheduled, Done today.
- **Settings:**
  - Dot, Chat import folders, Notifications (Telegram on/off, detail level, test, approval timeout);
  - Accounts: read-only login status per agent;
  - API keys are deferred, as is the API-key fallback.
- **Usage:**
  - Claude plan: the experimental SDK usage call from hub-helper, with a pinned SDK version and `USER` set for the Keychain login. Any
    failure → **"unavailable"** with the reason.
  - ChatGPT plan: `rate_limits` from the newest Codex session file → shown as of the last Codex run, **"stale"** after 6 h, and
    "unavailable" if none.
  - "Where it went": token shares per board from `session_usage`, labelled as estimates.
  - API spend: shown as "not connected"; it needs provider admin keys and isn't in scope.

## 8. Decisions I need from you

| # | Question | My recommendation |
|---|---|---|
| D1 | The hub MCP server has to be registered in **`~/.claude.json` and `~/.codex/config.toml` (global user config)**. Every Claude and Codex session then lists the hub tools; they refuse calls without a valid `hub_ref`. Needed for Codex pause/resume, worker reports, and the orchestrator and Dot tools. | Yes, in M1, through CloudCLI's MCP settings API (user scope). The alternative, parsing text markers in replies, is fragile |
| D2 | ~~Codex runs the approved command~~ **Decided:** hub-helper runs it itself, allowlisted types only (git push, gh pr create, board upload scripts), output sent back as Codex's next message. | — |
| D3 | **Reopened (see section 10).** A CloudCLI API key doesn't work for hub-helper | Minting short-lived JWTs, unless you choose otherwise |
| D4 | What Telegram messages contain. Telegram's servers see whatever is sent. | Card title + "needs you" + a tailnet link. No commands or file paths. Approve buttons in Telegram: not now |
| D5 | Phone access via `tailscale serve` to `127.0.0.1:3100` (tailnet-only HTTPS). You run that command. | Yes. Never `funnel` |
| D6 | After M0, CloudCLI has to run from the `hub` build to get the stop fix. That needs a restart, which you do. | Restart when you're not mid-chat |
| D7 | `design/` is untracked, and the screens contain real board and channel names. `agent-hub` is a public fork. | Don't commit `design/` here (move it to a private repo). The UI ships with neutral sample data; real boards are created at runtime |
| D8 | hub-helper as a `launchd` user agent (writes `~/Library/LaunchAgents/…`). | Yes, in M2, after you OK it |
| D9 | Permission prompts from CloudCLI sessions the hub didn't start (your ordinary chats). | Show them in the Inbox and ping, but **don't** auto-interrupt them after 15 min |

## 9. Risks and limits I already know

- **Interrupt then resume depends on the agent re-asking for the same action.** If it asks for something slightly different, you get a fresh
  prompt rather than a silent allow. That's the safe failure.
- **Text arrives in blocks.** Word-by-word Claude streaming needs a core patch (`includePartialMessages`), which is outside the "only the
  Codex fix" rule.
- **The Claude plan-usage call is explicitly experimental.** Hence the "unavailable" state, a pinned SDK, and a contract test that fails
  loudly when it changes.
- **Codex's no-network sandbox is the backstop for gates.** If your Codex config enables network for `workspace-write`, the gate becomes
  instruction-only. M1 checks this and warns in Settings.
- **CloudCLI's `auto` / `bypassPermissions` modes skip prompts entirely.** The hub never uses them for workers. Your own chats can still
  pick them, and those can't be gated.
- **Interrupting a Claude turn while a background task runs stops the task.** The background-work trap from the spike. The dispatcher
  checks `/running` before sending.
- **Out of scope for M0–M5:** PRs, Schedules and Projects tabs; "Other CLI…" (Cursor, OpenCode); per-role API keys and the API-key
  fallback; API spend; word-by-word streaming.

## 10. Changes made at approval (2026-12-02)

- **D1:** check per-session or per-project tool registration first (M1). Global only as a fallback, with tools that are no-ops outside hub
  sessions.
- **D2:** hub-helper runs approved Codex actions itself, allowlisted types only, output back as the next message (section 4).
- **D3, reopened: why not a CloudCLI API key.** It doesn't work, for a concrete reason.
  - CloudCLI accepts API keys only on its three `/api/agent` routes (`agent.routes.ts:101`, used at `:905`, `:914`, `:928`). Every other
    route and the `/ws` socket check only the JWT; the spike got 401 using the key on `/api/projects`.
  - `/api/agent` can start or continue a run and stream it. It can't:
    - see or answer permission prompts (WS only);
    - subscribe to sessions it didn't start;
    - read history, list sessions, list what's running, or stop a run;
    - change the model of an existing session.
  - Making keys work elsewhere is a core change, which is ruled out.
  - The remaining options are both JWTs, and neither is revocable per client:
    - (a) mint short-lived tokens from the signing secret, read-only from CloudCLI's DB;
    - (b) your password in hub-helper's `.env`, then log in for a 7-day token.
  - I recommend (a) with **15-minute** tokens, re-minted as needed. It stores no password, and stopping hub-helper ends its access within
    15 minutes. Rotating the secret cuts everything off at once.
- **D3, approved 2026-12-02:** 15-minute tokens from the signing secret, read from CloudCLI's own files at runtime, startup self-test, memory only
  (M1, CloudCLI client). The secret lives in CloudCLI's database, not in `.env` (`JWT_SECRET` isn't set), so "read from `.env`" means
  following `.env`'s `DATABASE_PATH`.
- **D4, D5, D6, D9:** accepted as recommended.
- **D7:** `design/` moved to a private repo.
- **D8:** launchd user agent in M2, plus a no-sleep setting in M2's done-check.
- **UI:** "Auto mode" is renamed **"Board rules"**.
- **M1** adds the Codex dependency check and proposal.


## 11. Running the hub build (since 2026-12-02)

- CloudCLI runs from `agent-hub-dev` (branch `hub`) on Node v22.23.5. It's the official build, checksum-verified, at `.local/node`
  (gitignored, not on the global PATH).
- `.env` is a copy of the main checkout's. `DATABASE_PATH` is absolute, so it's the same database.
- Runs as a launchd user agent, `com.agent-hub.cloudcli` (added 2026-12-06), like hub-helper: it starts at login, launchd
  restarts it if it crashes (not after a clean stop), and it logs to `.local/logs/cloudcli.log`. It gets a clean environment:
  `HOME`, `USER`, `LANG` and a `PATH` with `.local/node/bin`, `~/.local/bin` (claude) and Homebrew (codex, git, gh); the rest
  comes from `.env`. From `services/hub-helper`:
  - `npm run cloudcli:restart`: after rebuilding CloudCLI (SIGTERM, a clean shutdown, then a fresh start);
  - `npm run cloudcli:status`, `cloudcli:print` (the plist), `cloudcli:install`, `cloudcli:uninstall` (also stops it).
  - `cloudcli:install` refuses while something else listens on `SERVER_PORT`, so stop a hand-started copy first:
    `kill -TERM $(lsof -tiTCP:3001 -sTCP:LISTEN)`.
- **App icon.** hub-ui has a web app manifest and icons (`apps/hub-ui/scripts/make-icons.mjs` redraws them). Safari's
  File → Add to Dock on the Mac, or Share → Add to Home Screen on the phone, opens the hub in its own window.

## 12. M1 findings (2026-12-02)

### D1: how agents get the hub tools

All results are from real sessions through the running CloudCLI, with a probe MCP server that logs every call. Every temporary edit to
`~/.codex/config.toml` was restored and checked byte-identical.

| Agent | Per folder | Per session | Global |
|---|---|---|---|
| Claude | **Works.** A `.mcp.json` in the session's folder is loaded (CloudCLI runs the SDK with `settingSources: ['project', …]`), even without `enabledMcpjsonServers` | Not possible: CloudCLI takes MCP servers only from `~/.claude.json`, and chat options can't add any | Not needed |
| Codex | **Doesn't work.** A project `.codex/config.toml`, even in a trusted folder, starts the server, but its tool is never offered to the model | Only via `-c` flags (works on the CLI), which CloudCLI can't pass without a core change | **Works**, but only with `default_tools_approval_mode = "approve"` |

Codex blocks every MCP call under CloudCLI's `acceptEdits` approval policy ("never") unless the server is pre-approved. That's safe here
because the hub tools can't act on their own: `request_approval` only records a request, and nothing runs until you approve.

**Decision, per your D1 rule:**

- **Claude:** hub-helper writes `.mcp.json` (only its own `agent-hub` entry) into the folders it starts sessions in.
  - In a git repo it adds `.mcp.json` to `.git/info/exclude`, which is local and never committed.
  - If the folder already has a `.mcp.json`, hub-helper doesn't touch it. It reports the folder in Settings and doesn't start the session.
  - Your own terminal sessions in such a folder also see the server, and Claude Code asks you to approve it there. Its tools do nothing
    without a valid `hub_ref`.
- **Codex:** one global entry, `[mcp_servers.agent-hub]` in `~/.codex/config.toml`, with `default_tools_approval_mode = "approve"`.
  - Every tool answers "not a hub session" and has no effect unless its `hub_ref` matches a live hub session.
  - It's written once, after a backup. Settings shows it and can remove it.
  - Whether Codex can reach it over HTTP with a bearer token, or needs a small stdio shim, is tested when the endpoint exists.

### Codex and dependencies

Tested in a throwaway folder under Codex 0.173's `workspace-write` sandbox (the CLI CloudCLI runs):

- DNS fails (`curl` exit 6).
- `npm install` fails.
- `pip install -r requirements.txt` fails.
- `npm install --offline` fails too.

**A Codex worker can't add or install any dependency.** The same isolation is what stops push and upload from inside Codex.

**Proposal: a fourth approvable type, `install dependencies`, run by hub-helper like the others (D2).**

- Codex calls `request_approval` with a structured request instead of a shell string: `{manager: npm|pnpm|pip|cargo, add: [name@exact-version], from_lockfile: bool}`.
- hub-helper builds the command itself:
  - `npm ci` or `npm install --save-exact name@version`;
  - `pip install -r requirements.txt` into the project's `.venv`;
  - `cargo fetch`.
- It runs in the card's folder with **install scripts off** (`--ignore-scripts`; pip `--only-binary=:all:`).
- A package that needs its install scripts shows that as an extra, explicit line in the approval. The approval shows the exact packages
  and versions.
- Output goes back to the same Codex session as its next message, as for the other types.
- Where dependencies are known up front, the board's spec stage (Claude, live prompts) can install them before Codex builds.

**Not recommended:** giving build workers network access. That's a global Codex setting, not per board, and it would remove the push and
upload backstop.

**Your call:** add `install dependencies` to the approvable types? Until you say yes, Codex workers that need a new package stop with a
question on the card. The approvable-type mechanism is generic, so adding it is a small change.

## 13. M1 status (2026-12-02)

**Done, in `services/hub-helper`.** Tests: 48 passing; typecheck clean; oxlint clean (26 files).

- Schema (section 2, plus `approvals.interruptible`, `action_hash` and `inbox_media.root`) and migrations.
- CloudCLI client:
  - credentials (D3, with the conditions you set) and the startup self-test, which names the failed step;
  - REST, and a socket that keeps every running session subscribed, reconnects and replays.
- Approval flow (section 4): live prompts, the timed interrupt, approve and continue the same session, one-time grants, send back,
  restart and reconnect recovery, and D9.
  - "Same action" ignores cosmetic fields: a Bash `description` doesn't matter, the command does.
- Codex approvals (D2): allowlisted commands, parsed without a shell, run once by the hub, with the output sent back as the next
  message.
- Hub tools at `/mcp`: `request_approval`, `request_review` (with media), `ask_user`, `report_result`. All of them do nothing without a
  valid `hub_ref`.
- Media with full `Range` support, including HEAD and 416, and symlink-escape checks.
- Telegram pings (D4: no commands), deduped and retried. The bot token never reaches the log or the database.
- Owner and cross-site guards, a capped settings endpoint, and an event socket for the UI.
- `npm run codex:register` / `codex:unregister` (D1) and `npm run telegram:chat-id`.

**Verified live against the running CloudCLI:**

- The self-test passes, and a missing token or a wrong `.env` path makes hub-helper refuse to start with the step named.
- A hub Claude session with a 1-minute timeout:
  1. the prompt reached the inbox;
  2. the interrupt fired 2 ms after the timeout, with no answer sent;
  3. approved through the API;
  4. the same session resumed;
  5. the re-asked command was allowed once by the grant, and the file was written;
  6. one inbox item, nothing re-prompted.
- Codex 0.173 reaches `/mcp` over HTTP with `bearer_token_env_var`. For a non-hub `hub_ref` the tool answers "Not an Agent Hub
  session". A Codex without `HUB_MCP_TOKEN` in its environment, as in a terminal, runs normally.

**Done on 2026-12-02 (after the M1 commit):**

- CloudCLI restarted from `agent-hub-dev` (PID 37643, detached), so its agents now get `HUB_MCP_TOKEN`. hub-helper reports
  `configStale: false`.
- `npm run codex:register` ran. Backup: `~/.codex/config.toml.agent-hub-backup-2026-12-02T20-14-04-138Z`.
- Live Codex push check:
  1. a Codex hub session called `request_approval` for `git push origin main`;
  2. the inbox showed "Codex asks to run: git push origin main", and the bare remote was still empty;
  3. approved through the API;
  4. the hub pushed once (exit 0, 50 ms), and the remote got the commit;
  5. Codex got "Approved and run by the hub (once) … exit 0" as its next message and summarized it.
  The test project is archived and the folder removed.

**Waiting on you:**

1. **Telegram:** a bot token and chat id in `services/hub-helper/.env`, to see a real ping.
2. **D-deps:** add `install dependencies` as an approvable type (section 12)?
3. Still to verify live: `request_review` from a Claude session (covered by tests, not yet run live).

## 14. M2 status (2026-12-03; done 2026-12-04)

**Built:** `apps/hub-ui` (Next.js 16, static export) and the M2 parts of hub-helper.

- **Inbox, desktop and phone.**
  - List with category chips and counts; open items first, then snoozed ones; "recently resolved".
  - Approval pane: the exact input (Bash command, file and content, edits as before/after, or the Codex argv and folder), a live
    countdown to the pause, and what approving does.
  - Review pane: audio player with a waveform from cached peaks, click/drag/keyboard seeking over `Range`, images and video,
    "What the agent did".
  - Questions get an answer box instead of Approve.
  - Phone layout below 900 px, as in `InboxPhone`.
  - Live updates over `/api/events`; the nav badge and tab title carry the count.
- **Settings (M2 part):** approval timeout (capped), no-sleep switch with its live state, Telegram test ping, CloudCLI connection and a
  stale-config warning.
- **hub-helper additions:** `GET /api/inbox?status=active&category=` with counts, a richer `GET /api/inbox/:id`,
  `GET /api/media/:id/peaks`, `PATCH /api/settings {keepAwake}`, `POST /api/settings/telegram/test`, serving `apps/hub-ui/out`,
  ping links `/inbox/<id>` redirected into the app, `npm run service:*` (launchd, D8).
- Dot, Chats, Board and Usage are placeholders. PRs, Schedules and Projects are left out of the nav, as planned.

**Changes found necessary while building (recorded so later milestones keep them):**

1. **Decisions wait for the agent's turn to end.** An agent that calls `request_review` is usually still finishing its turn
   when you answer, and CloudCLI refuses messages mid-turn (`RUN_IN_PROGRESS`). Live, this left an approved review stuck open. Now
   the item resolves at once and the message is kept (`inbox_items.outbox_message`, migration 002). It's delivered on the
   session's `complete`, with the 15 s sweep as a backstop that never sends into a running session. Verified live: a review approved
   mid-turn was delivered when the turn ended.
2. **The hub's reporting tools are pre-allowed for Claude hub sessions.** That's `request_review`, `ask_user` and `report_result`,
   via `toolsSettings.allowedTools`. Otherwise each would raise its own permission prompt before the real decision. They file things
   for you and run nothing. Nothing else is pre-allowed.
3. **Every hub message re-asserts the session's mode.** Answering a question used to send no mode at all.
4. **The owner check fails closed behind a proxy.** Only a direct request to a loopback `Host` counts as the desktop. Anything
   proxied (another `Host`, `X-Forwarded-*`, `Tailscale-*`) must carry `HUB_OWNER_TAILSCALE_LOGIN`. Otherwise a tailnet device
   with no user identity (a tagged server, for example) would have passed as the desktop through `tailscale serve`.
5. **No framing:** `X-Frame-Options: DENY` and `frame-ancestors 'none'` on every response (clickjacking on the approve buttons).

**Verified:**

- hub-helper: 65 tests, typecheck clean.
- hub-ui: typecheck clean, `next build` with no warnings, oxlint clean on both packages.
- Browser tests (Playwright, installed Chrome, no download): 12 scenarios at desktop and phone sizes. Passed 3× in a row (36/36).
  - live allow;
  - timeout → pause (abort, never a deny) → approve → same session → the re-ask allowed once by the grant;
  - send back with feedback;
  - review audio: 90-bar waveform, a seek that triggers a mid-file `Range` request, keyboard seek, approve with a note;
  - live arrival with the badge;
  - ping link → item, question answered;
  - chips and snooze;
  - settings;
  - approve while the agent is still busy;
  - Codex approved from the phone (runs once, output shown);
  - the phone card and list;
  - tap-to-seek on the phone.
- **Live, against the real CloudCLI, driven through the app in Chrome:**
  - A Claude prompt appeared without a reload; Allow once ran the command 1.1 s after the prompt showed.
  - A Claude `request_review` with a real mp3: no extra prompt, waveform, seek to the middle, approved mid-turn and delivered
    when the turn ended.
  - Codex `git push` approved from the phone layout: the hub pushed once to a local bare remote, and Codex got the output.
  - No-sleep on: `pmset -g assertions` shows `caffeinate` "asserting on behalf of" hub-helper's pid. Off: gone.

**Phone access (D5), done 2026-12-04:** you enabled HTTPS certificates on the tailnet, then `tailscale serve --bg 3100` was run.
`tailscale serve status` shows `https://<your-mac>.<your-tailnet>.ts.net (tailnet only)` proxying to `127.0.0.1:3100`. Checked
through that address:

- `/api/health`, `/inbox/` and a `PATCH /api/settings` return 200, with a valid certificate. The WebSocket upgrade on `/api/events`
  returns 101. The frame-blocking headers are present.
- A forged `Tailscale-User-Login` sent through serve still passes: serve replaces it with the real login.
- Against `127.0.0.1:3100` directly, these all return 403:
  - proxy headers with no owner login;
  - proxy headers with a different login;
  - a non-loopback `Host`.
- A plain loopback request (the desktop) returns 200.

**Waiting on you:**

1. ~~`tailscale serve --bg 3100`~~ Done (see above). To undo: `tailscale serve --https=443 off`.
2. ~~The manual check on a real iPhone over Tailscale~~ Done 2026-12-04. The iPhone joined the tailnet. A
   Claude `request_review` with a 40 s mp3 sent a Telegram ping. From Safari on the phone, the waveform showed and the mp3 played and
   seeked. "Looks good" resolved the item, and the decision was sent to the session the same second. The test project was archived
   and its folder removed.
   - Note: the iPhone first showed "server not found" because it wasn't in this tailnet, then "server stopped responding" while the
     Mac's Tailscale was restarting.
3. ~~Optional `npm run service:install`~~ Done 2026-12-04 (D8): `service:status` reports `loaded: running`, and hub-helper is
   reachable on loopback and through the tailnet.
   - Keep-awake was saved as off by an earlier test, and the saved value outranks the service default, so it was turned back on in
     Settings. `pmset -g assertions` then showed caffeinate asserting on behalf of the service's pid.
   - A `kill -9` of hub-helper was restarted by launchd in about 2 s, and keep-awake came back with the new pid.
4. ~~The M2 done-check~~ **Passed 2026-12-04.** The Mac was on battery with a 1-minute sleep timer and the lid open.
   - A Claude live prompt (`date > done-check.txt`) arrived at 01:39:01. The screen was locked, and the display had been off since
     01:35:04.
   - It was allowed from the phone at 01:49:08 (`decided_via: phone`), and the command ran the same second.
   - `pmset -g log` shows no sleep events during the test. After 01:35:04, the only lasting idle-sleep assertion was hub-helper's
     caffeinate (on behalf of the service's pid). Claude's own `Electron` assertion was released at 01:34:46, and the display assertion
     was released when the display turned off.
   - The first attempt (01:21) was cancelled and rerun at your request. The Mac didn't sleep during it either.
   - The test projects were archived and their folders removed.

**M2 is done.** Still open: the "install dependencies" approvable type (deferred to M4). M3–M5 wait for you.


## 15. M3 status (2026-12-04)

**Your choices for M3:** Chats lists every folder CloudCLI knows, and you can narrow it in Settings; "Board rules" is hidden until
M4; the D9 split stays (chats you hold in CloudCLI's own UI get the Inbox and pings, but no automatic pause).

**Built:**

- **hub-helper:**
  - `src/chats.ts`: the folder list, the chat view, history, and the composer's actions;
  - `src/handoffs.ts`: switching agent (section 5);
  - `src/live.ts`: the live-event relay;
  - `threads.ts`: adopting CloudCLI sessions and adding linked sessions;
  - migration `003_chats.sql`, which adds columns only.
- **hub-ui:** the Chats screen (list, thread, picker, composer, handoff panel), a small safe Markdown renderer, and the import-folders
  section in Settings.

**API.** These routes are keyed by CloudCLI session id rather than thread id (section 3 had `/api/threads/:id/…`), because a chat
only becomes a thread on first use:

- `GET /api/chats?q=`, `GET /api/chats/catalog`, `POST /api/chats`;
- `GET /api/chats/:sessionId`, `GET …/messages?limit&offset`;
- `POST …/messages`, `POST …/stop`, `PUT …/selection`, `POST …/clear-context`, `POST …/scheduled`;
- `DELETE /api/chats/scheduled/:id`;
- `POST …/handoffs`, `PUT /api/handoffs/:id`, `POST /api/handoffs/:id/send|discard`;
- `POST /api/attachments` (raw body, at most 10 MB);
- `/api/events`: a browser can send `{type:'watch', sessionIds}` and then gets `session.event` frames for those sessions only.

**Decisions made while building:**

- **Permission modes.** Codex offers only `acceptEdits` ("Work in this folder"). CloudCLI maps Codex `default` to `on-request`,
  which Codex under CloudCLI can't answer, so actions would fail instead of asking. Claude offers `default`, `acceptEdits` and
  `plan`.
- **A folder with its own `.mcp.json`** still gets chats, without the hub tools; the chat says so. Workers there are still refused,
  as section 12 says.
- **"No folder" chats** get their own folder under `~/.agent-hub/loose/`. The Codex app's `~/Documents/Codex/<date>/…` chats are
  grouped there too.
- **Archived chats.** A hub chat whose sessions are no longer in CloudCLI's list (archived there) is hidden in the hub too, after a
  2-minute grace for new chats.
- **"Billed to"** reads CloudCLI's login check. For Claude that check says "not authenticated" even though sessions work (the login
  is in the Keychain), so the picker says it can't confirm the plan instead of guessing.
- **Handoff summaries** come from the outgoing agent, using the fixed headings Goal, Decided, Branch, Open questions, Files. If
  hub-helper restarts while one is being written, that handoff is marked failed rather than left hanging. A failed summary can be
  written by hand.

**Verified:**

- **Unit tests:** 81 for hub-helper (16 of them for M3). Lint is clean, and both apps typecheck and build.
- **Browser tests:** 22 (12 inbox, 8 chats on desktop, 2 on phone), passing 3 runs in a row. They cover:
  - the list, history and Markdown;
  - sending, which adopts the chat (preamble once), and live events then history;
  - the background-work confirm, and Stop;
  - the picker and Tab between modes;
  - a full Claude → Codex handoff with an edited summary;
  - a new "no folder" chat with an attachment, and scheduling then cancelling a message;
  - a live prompt allowed from the chat's timeline;
  - the import-folders setting;
  - the phone layout.
- **Live, through the running service, with real agents:**
  1. a new Claude chat (Haiku, low effort);
  2. a second message, with no preamble in the history;
  3. a summary from Claude, then a new Codex session (`gpt-6-luna`, low effort) that replied;
  4. a summary from Codex, then the first Claude session resumed with the same id, which replied.
  - Screenshots of that chat on desktop and phone were checked.
  - The test projects were archived and their folders removed.
- **Bugs found live and fixed:**
  - CloudCLI sends a token-usage `status` event after `complete`; it was taken as a new run, so the chat looked busy forever.
  - CloudCLI can still list a run for a moment after it ends; a send right then now waits up to 2 s instead of failing.
  - A DELETE carried a JSON content type with no body, so cancelling a scheduled message failed.
- **Cleanup:** four leftover M0/M1 test projects in `/tmp/cloudcli-spike` were archived in CloudCLI.
- **Database backup:** `~/.agent-hub/hub.db` was backed up to `hub.db.bak-pre-m3` before the migration.

**Phone navigation (added after your question, 2026-12-05):** below 900 px the left rail is hidden, and until now only the Inbox
had a way out (a Settings button), so the phone couldn't get from Chats to the Inbox. There is now a bottom tab bar with Chats,
Inbox (with the waiting count) and Settings. It hides while a chat is open full screen, which has its own back button. The Inbox's
Settings button was removed as a duplicate. Dot, Board and Usage join the tab bar when they exist (M4/M5). A browser test covers
moving between the tabs.

**Not done in M3:**

- Word-by-word streaming (text still arrives in whole blocks; section 1).
- `@` file mentions and `/` commands in the composer.
- Renaming or archiving chats from the hub (do it in CloudCLI).

**Waiting on you:**

- A look at Chats on your Mac and your iPhone: `https://<your-mac>.<your-tailnet>.ts.net/chats/`.
- The go-ahead for M4.


## 16. M4 status (2026-12-05)

**Built:**

- **hub-helper:**
  - `src/boards.ts`: boards, roles, cards, dependencies, events, decisions;
  - `src/dispatcher.ts`;
  - `src/orchestrator.ts`;
  - `src/git.ts`;
  - the board tools in `mcp.ts`;
  - "Board rules" (Claude `default` plus a per-role allowlist of file tools, never the shell);
  - migration `004_board.sql`, which adds columns and indexes only.
- **hub-ui:** the Board screen (orchestrator panel, columns with drag and drop, card drawer, board settings, new board, phone tabs),
  and Board in the phone tab bar.

**API:**

- `GET/POST /api/boards`, `GET/PATCH/DELETE /api/boards/:id` (DELETE archives);
- `POST /api/boards/:id/cards`, `PATCH/DELETE /api/cards/:id`, `GET /api/cards/:id/events`;
- `DELETE /api/boards/:id/decisions/:decisionId`;
- `POST /api/boards/:id/orchestrator`.
- Board tools for the orchestrator: `list_cards`, `get_card`, `create_card`, `update_card`, `move_card`, `remember_decision`. They are
  pre-allowed for Claude and refused for any session that isn't that board's orchestrator.

**How the dispatcher behaves:**

- **Starting work.** Every 5 s and on board changes, a Ready card whose dependencies are done, on a board with a free worker slot,
  is claimed in one transaction: unique `(card, stage, attempt)`, then the card moves to Picked up. Then its stage's role session
  starts with a worker brief: stage, card, board instructions, decisions, context files, and how to report.
- **Continuing work.** The same role on the same agent continues in its earlier session. The next stage on another agent is a new
  linked session in the card's thread.
- **When a turn ends, `report_result` decides:**
  - **done:** the next stage goes to Ready, or the card is Done;
  - **spec done:** a review in the Inbox. Approving it moves the card to Ready if "Start building as soon as I approve a spec" is on,
    or to Draft at the build stage if it's off. Sending it back returns your feedback to the spec writer;
  - **blocked:** a question in the Inbox; your answer resumes the worker;
  - **needs_review:** a review; approving it finishes the stage.
- **No report:** one nudge in the same session, then Needs you.
- **Errors:** up to 2 retries in the same session, then Needs you.
- **Stopped by you:** Needs you.
- **Plan limit:** pause, or "Switch to the other agent", which starts a linked session on the other agent.
- **Back to work.** A card parked for an approval, review or question returns to Picked up when its worker starts new work. A
  reconnect replaying the old turn doesn't count.
- **Moving a card yourself:** moving it out of Picked up stops its worker; moving it anywhere but Needs you ends its current
  attempt; moving it to Ready is refused while its Inbox item is open.
- **Restarts:** an attempt claimed but never started is parked in Needs you and not restarted by itself. An attempt whose run ended
  while hub-helper was down is judged at startup.

**Decisions made while building:**

- **Codex and git (found live).** Codex's `workspace-write` sandbox makes `.git` read-only ("Operation not permitted" on
  `.git/refs`), so Codex can't create a branch or commit. For Codex build and review stages, the hub does it:
  - it puts the board folder on the card's branch before the worker starts;
  - it commits the worker's changes on that branch when it reports done, and right before running an approved push;
  - commits are local, on the card branch only; pushing is still a gated action that waits for you.

  Claude workers do their own git (they aren't sandboxed), and their `git push` prompts like any command.
- **Gates.** The two "Move to Needs you before…" switches are shown as always on. With Bash never pre-allowed, and Codex limited to
  `request_approval`, nothing can turn them off safely in this version.
- **The API-key option** for plan limits is shown but disabled, as section 6 says.
- **Board archiving** was added so test boards can be cleaned up. It hides the board; its data stays.
- **Workers share the board folder.** Two workers on one folder at the same time can collide (branches, files). Keep "Workers running
  at once" at 1 for a repo where cards touch the same files, as the design's sample instructions say.

**Verified:**

- **Unit tests:** 101 for hub-helper, 20 of them for M4. They cover:
  - claiming, capacity and dependencies;
  - briefs and modes;
  - the spec review in both settings;
  - nudge, retries, stop, both plan-limit policies, and blocked → answer → done;
  - approval parking and resuming;
  - restart recovery with no second start;
  - the orchestrator and its board tools;
  - HTTP;
  - Codex git with a real repo (branch, commit before push, commit on done);
  - the replay guard;
  - send retries.
- **Browser tests:** 27, passing 3 runs in a row; 5 of them are for the board, on desktop and phone.
- **Live, through the running service** (Haiku and `gpt-6-luna`, low effort, in a throwaway repo with a local bare remote):
  1. **A Claude spec → build card.** The spec writer wrote `docs/specs/LV-001.md` (one command prompt), the spec review was
     approved, and the build started at once. Claude's builder branched, committed and asked to push (prompted, allowed), and the
     card went to Done. The remote branch `lv-001` passes `node test.js`.
  2. **A Codex build card.** The hub created branch `lv-003`, and hub-helper was `kill -9`ed 6 s into the run (launchd restarted it in
     about 2 s). Codex then asked to push through `request_approval`; on approval the hub committed and pushed, and the card went to
     Done. The remote branch `lv-003` passes `node test.js`. Each card had one session and one attempt per stage; no attempt ran
     twice.
  3. **The orchestrator (Haiku).** It created two research cards with a dependency and saved a decision through its board tools,
     with no permission prompts. History hides the hub's lines.
  - Screenshots of the board, the card drawer, settings and the phone board were checked.
  - The test boards were archived, their CloudCLI projects archived, and the folders removed.
- **Bugs found live and fixed:** Codex's git sandbox; a reconnect replay pulling a parked card back; nudges refused while CloudCLI
  still said "in progress"; a parked "no report" card reviving; a card moved to Done keeping an open attempt.
- **Database backup:** `~/.agent-hub/hub.db` was backed up to `hub.db.bak-pre-m4` before the migration.

**Still open for you:**

- ~~The "install dependencies" approvable type~~ Added 2026-12-05 at your request (see below).
- **A look at the Board on your Mac and iPhone,** and the go-ahead for M5 (Dot, Settings, Usage).


### Install dependencies (added 2026-12-05)

Codex's sandbox has no network, so Codex asks through a new hub tool, `request_install({manager, add, from_lockfile, allow_scripts,
reason})`. The hub builds the command itself and runs it once you approve, as in section 12.

**Commands it builds:**

| Manager | Adding packages | From the lockfile |
|---|---|---|
| npm | `npm install --save-exact --ignore-scripts name@x.y.z…` | `npm ci --ignore-scripts` |
| pnpm | `pnpm add --save-exact --ignore-scripts …` | `pnpm install --frozen-lockfile --ignore-scripts` |
| pip | `.venv/bin/pip install --only-binary=:all: name==x.y.z…`, into the project's own `.venv` (created if missing) | `.venv/bin/pip install --only-binary=:all: -r requirements.txt` |
| cargo | `cargo add name@x.y.z`, then `cargo fetch` | `cargo fetch` |

**Rules:**

- Exact versions from the registry only: no ranges, URLs, git or paths. At most 20 packages per request.
- "From the lockfile" needs that lockfile to exist.
- `allow_scripts` drops `--ignore-scripts` (for pip, `--only-binary`), and the Inbox shows a separate warning line for it. Other
  notes appear the same way: creating a `.venv`, and pip not recording what it installs.
- The Inbox shows every step exactly. Steps run in order, without a shell, and stop at the first failure; Codex gets the output.
- Claude workers still run installs themselves, prompted like any command.

**Verified:**

- 4 unit tests: specs and refusals, each manager, steps stopping at a failure, and the tool end to end.
- 1 browser test: the exact steps, the warning line, and approving.
- **Live:** a Codex chat (`gpt-6-luna`) asked to install `left-pad@1.3.0`. The hub ran
  `npm install --save-exact --ignore-scripts left-pad@1.3.0` (exit 0); `node_modules/left-pad` and `package.json` have it. The test
  project was archived and its folder removed.


## 17. M5 status (2026-12-05)

**Built:**

- **hub-helper:**
  - `src/dot.ts`;
  - `src/usage.ts`;
  - Dot's tools in `mcp.ts`: `board_status`, `list_inbox`, `schedule_reminder`, `list_reminders`, `cancel_reminder`, plus the board tools
    with a board name or prefix;
  - Telegram on/off and detail level;
  - migration `005_dot_usage.sql`, which rebuilds the empty `schedules` table so a reminder doesn't need Dot's chat to exist.
- **hub-ui:** the Dot screen, the Usage screen, Settings (Telegram, Dot, Accounts, a link to Usage), and Dot in the phone tab bar.

**API:**

- `GET /api/dot`, `POST /api/dot/messages`, `POST /api/dot/morning-check`;
- `GET/POST /api/schedules`, `DELETE /api/schedules/:id`;
- `GET /api/usage?period=week|month[&refresh=1]`;
- `GET /api/accounts`;
- `PATCH /api/settings` also takes `telegramEnabled`, `telegramDetail` and `dot`.

**Dot:**

- **Its chat.** A Claude chat in its own folder (default `~/.agent-hub/dot`, created with a `MEMORY.md`). It starts with your first
  message on the Dot screen.
- **Context on every message.** The time and time zone, quiet hours, the watched boards (counts, and what waits on you), open inbox
  items, and reminders. The UI hides this block.
- **Pre-allowed tools:** its own file tools (`Read`, `Write`, `Edit`, …, for its memory), and the hub tools above. Everything else
  asks.
- **Reminders.**
  - Dot sets them through `schedule_reminder`, and you can add them on the Dot screen; they can repeat daily, on weekdays or weekly.
  - They fire as a Telegram ping and show on the Dot screen. They don't start a Dot turn.
  - Inside quiet hours (default 22:00–07:00) a reminder is held until the quiet hours end, and Dot's context says so.
- **Morning summary.**
  - It runs once a day at its time (default 07:00), or later that day if the Mac was asleep, but only after you've started talking to
    Dot.
  - The hub sends Dot the overnight card moves and reports from the watched boards, plus inbox counts, and Dot writes the summary.
  - A Telegram ping says it's ready, unless it runs inside quiet hours.
  - "Run it now" in Settings runs it at once.
- **Folder.** Dot's folder can't change while Dot has a chat; move its files first.

**Usage:**

- **Claude plan.** hub-helper calls the Agent SDK's `usage_EXPERIMENTAL_…` with a prompt that never sends a turn. It uses the SDK
  CloudCLI installed in this repo (0.3.311), passes `USER` and `HOME` so the Keychain login works under launchd, and closes the CLI
  process afterwards. Readings are cached for 5 minutes. Any failure shows "unavailable" with the reason.
- **ChatGPT plan.** `rate_limits` from the newest `~/.codex/sessions/**` file, "stale" after 6 h.
- **Where it went.** Tokens per board, Dot and chats, over 7 or 30 days, among sessions run through the hub:
  - Claude counts input + cache writes + output per assistant message, once per message id;
  - Codex counts the growth of `total_token_usage`;
  - CloudCLI's session ids differ from the CLIs' transcript ids, so the transcript is found through CloudCLI's database
    (`sessions.jsonl_path` / `provider_session_id`, read-only, as hub-helper already reads it for the signing secret);
  - archived boards are labelled.
- **API spend:** "not connected".
- Readings are kept in `usage_snapshots` for 30 days. The `session_usage` table wasn't needed.

**Verified:**

- **Unit tests:** 115 for hub-helper, 10 of them for M5. They cover:
  - Dot's folder, context and history;
  - reminders (firing, quiet hours, repeating, cancelling);
  - the morning check (once a day, only after you've talked to Dot, no ping in quiet hours);
  - Dot-only tools and board tools by name;
  - Telegram on/off and minimal detail;
  - the ChatGPT plan (ok, stale, unavailable) and the Claude plan (ok, unavailable, cached);
  - token counting and shares;
  - the id mapping;
  - HTTP.
- **Browser tests:** 32, passing 3 runs in a row.
- **Live, through the running service:**
  - **Usage:** both plans read correctly: the Claude plan's session and weekly windows, and the ChatGPT plan's weekly window. "Where it went"
    showed this week's real shares.
  - **Dot (Haiku, a throwaway folder):** it set a reminder, read the board status and inbox, and wrote "likes short answers" to its
    `MEMORY.md`, with no permission prompts. The reminder came due inside quiet hours and was held until 07:00 with no ping. The
    morning summary ran and wrote a summary, with no ping.
  - **Reset:** Dot was reset afterwards (its settings, chat link and test reminders cleared; the test project archived and its folder
    removed), so your Dot starts fresh.
- **Database backup:** `~/.agent-hub/hub.db` was backed up to `hub.db.bak-pre-m5` before the migration.

**Not done:**

- API keys and API spend (deferred, as planned).
- Telegram buttons (D4: not now).


### File permissions are scoped to the session's folder (fixed 2026-12-05)

**Tested at your request.** A Claude worker on "Board rules" was asked to write inside its folder, write outside it, edit a file
outside it, and write to `../escape.txt`.

- **Before the fix:** `Write` and `Edit` were pre-allowed as bare tool names, and the writes outside the folder (absolute path and
  `../`) went through without asking. The outside edit failed only because the file hadn't been read first, and `Read` was also
  pre-allowed. Dot's memory tools used the same mechanism.
- **The fix:** the hub now sends Claude permission rules scoped to the session's own folder.
  - The file-editing tools become `Edit(//<folder>/**)`, which covers Edit, MultiEdit, Write and NotebookEdit.
  - The reading tools become `Read(//<folder>/**)`, which covers Read, Glob, Grep and LS.
  - Wildcard characters in folder names are escaped. With no folder, no file tool is pre-allowed.
  - Anything outside the folder falls through to a normal permission prompt in your Inbox.
- **Verified live, through the running service, after the fix:**
  - writing and reading inside the folder needed no prompt;
  - the outside write, the outside read and the `../` write each raised a prompt; the test denied them, and nothing changed on disk;
  - the same held for a board folder with spaces in its path (`scope two/my repo`), including a new subfolder.
- **Archiving a board** now also closes its cards' open Inbox items. A leftover from this test was closed at startup.
- 117 unit tests and 32 browser tests pass; lint is clean. The test boards were archived, their projects archived, and the folders
  removed.


## 18. Hardening (2026-12-06)

### Backups

- **Private backup on GitHub:** `agent-hub-backup` (private) holds `hub` and `fix/codex-stop-process-group` as they were before the
  history rewrite, and the tag `backup/pre-hardening`.
- **Time Machine:** `tmutil destinationinfo` says **no destination is configured**, so Time Machine backs up nothing on this Mac.
  `~/.agent-hub` isn't excluded (`tmutil isexcluded`: Included), so it would be covered once a destination exists. Until then, the
  nightly copies below are the only backup, and they sit on the same disk.
- **Nightly database backup:** `services/hub-helper/scripts/backup-db.sh`, run by the user agent `com.agent-hub.backup` at 03:30
  (launchd runs a missed time when the Mac wakes).
  - It uses `sqlite3 .backup`, SQLite's online backup, which is consistent while hub-helper writes; a file copy of a WAL database
    isn't.
  - It switches the copy to a single self-contained file, checks it with `PRAGMA integrity_check`, and keeps the newest 14 in
    `~/.agent-hub/backups/hub-<date>_<time>.db` (mode 600; the folder is mode 700).
  - Dot's folder (its memory files) is archived next to each copy as `hub-<date>_<time>-dot.tgz`, also 14 kept.
  - Commands: `npm run backup:install | backup:uninstall | backup:status | backup:run` (in `services/hub-helper`). The log is
    `.local/logs/backup.log`.

**Restoring the database:**

1. Stop hub-helper: `launchctl bootout gui/$(id -u)/com.agent-hub.hub-helper`.
2. Set the current files aside: `cd ~/.agent-hub && mkdir -p restore-aside && mv hub.db hub.db-wal hub.db-shm restore-aside/ 2>/dev/null`.
3. Copy the backup you want: `cp backups/hub-YYYY-MM-DD_HHMMSS.db hub.db && chmod 600 hub.db`.
4. Optionally check it: `sqlite3 hub.db 'PRAGMA integrity_check;'` should print `ok`.
5. Start hub-helper again: `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.agent-hub.hub-helper.plist`. Then check that
   `curl -s http://127.0.0.1:3100/api/health` answers.
6. Dot's memory, if needed: `tar -xzf backups/hub-YYYY-MM-DD_HHMMSS-dot.tgz -C ~/.agent-hub`, after moving the current `dot`
   folder aside.

A backup is a whole-database snapshot. Approvals that were live at the time don't come back as live prompts: CloudCLI keeps those in
memory. They show in the Inbox as they were.

### Lid-closed sleep and the "Mac reachable" indicator

**What the Mac does now:**
- Settings: `sleep 1` on battery and on power, with display sleep after 10 min on battery and 20 min on power.
- Power Nap is on, and `tcpkeepalive` is on.
- hub-helper's keep-awake (`caffeinate -i`, on behalf of the service's pid) stops idle sleep only.
- The power log shows "Entering Sleep state due to 'Clamshell Sleep'" on 3, 4 and 5 December while keep-awake was active: closing
  the lid overrides it.

**The indicator:**
- **hub-helper (`src/power.ts`)** reads the power source and battery (`pmset -g batt`), the lid (`ioreg … AppleClamshellState`) and
  external displays (`system_profiler SPDisplaysDataType -json`). It works out whether closing the lid would sleep the Mac and
  says so in words. The answer is part of `GET /api/health` (`power`) and is cached for 30 s.
- **hub-ui (`lib/mac.tsx`)** asks every 20 s, with a 5 s limit, and again when the page comes back to the front. A sleeping Mac
  doesn't close the phone's socket; it just stops answering, so the socket alone isn't enough.
- **Where it shows:**
  - a chip at the top of the phone Inbox ("Mac awake · on battery 91% · closing the lid sleeps it");
  - a dot on the Settings tab and rail link: amber if the Mac may sleep, red if it's unreachable;
  - a "This Mac" section in Settings;
  - a bar at the top whenever the Mac stops answering: "Can't reach your Mac since 12:41 AM. It may be asleep (lid closed?) or off
    Tailscale."
- **What it can't do:** a page opened after the Mac fell asleep can't load at all, so the indicator only helps on a page that's
  already open.
- **Tests:** 1 unit test (battery, power without a display, power with one, keep-awake off, unreadable). 1 phone browser test
  (the chip, the Settings verdict, and going offline and back).

**Your choices (2026-12-06):** D, the Pi watchdog: done. C (`disablesleep`): skipped. A and B (lid open, or power plus an
external display or a dummy plug) are always available.

**The Pi watchdog:**
- **The script** is `services/hub-helper/scripts/watchdog.sh`, installed on the Pi as `~/.local/bin/agent-hub-watchdog.sh`. Cron
  runs it every 3 minutes, and it logs to `~/.local/state/agent-hub-watchdog/log`.
- **What it does:** it asks the hub's `/api/health` over Tailscale. The Pi belongs to the same Tailscale user, so it passes the owner
  check. After 2 misses in a row (about 6 minutes) it sends one Telegram message, "your Mac stopped answering at about HH:MM", and
  when the hub answers again, "your Mac is answering again (it was unreachable for about N min)".
- **Quiet hours** (22:00–07:00) hold messages back; an outage still going when they end is reported then.
- **Config** is `~/.config/agent-hub-watchdog/env` on the Pi (mode 600): the hub's URL, the Telegram bot token and chat ID, quiet
  hours, and the threshold.
  - **This is a second copy of the bot token,** on the Pi. If you change the token, update it there too.
  - The script never prints the token, and passes it to `curl` on stdin, so it doesn't show in the process list.
- **Checks:** a dry run on the Mac covered down, alert once, back, and quiet hours. On the Pi, the first run saw the hub up, and a test
  message from the Pi reached Telegram (HTTP 200).
- **To remove it:** on the Pi, run `crontab -l | grep -v agent-hub-watchdog | crontab -`, then delete the two files.

### Who can reach the hub (checked 2026-12-06)

**Devices on the tailnet** (`tailscale status`): this Mac, the Pi (Linux) and the iPhone (which now reports its name as
"localhost"). All three are owned by your login. None are tagged, none are shared in from another tailnet, and that login is the only
user this node knows.

**The only way in from another device** is `tailscale serve`: HTTPS on 443, tailnet only (funnel is off), proxied to
`127.0.0.1:3100`.

**hub-helper's checks:**
- It binds `127.0.0.1` only; its config refuses any non-loopback `HUB_HOST`. A connection from anything but loopback gets 403.
- A request that looks proxied (a non-loopback `Host`, or `X-Forwarded-*`, `Forwarded` or `Tailscale-*` headers) must carry
  `Tailscale-User-Login` equal to `HUB_OWNER_TAILSCALE_LOGIN`. Serve sets that header from Tailscale's identity and replaces any
  value the client sends. A tagged device gets no login header, so it's refused.
- A direct request from this Mac to a loopback name counts as you at the desk.
- `Origin` must be the hub's own, every state change needs `X-Hub: 1`, no CORS headers are ever sent, and `/mcp` needs the bearer
  token.
- So **your three devices can all use the hub fully,** the Pi included: it passes the owner check like the phone, though its
  watchdog only needs `/api/health`.

**CloudCLI** listens on `127.0.0.1:3001`.
- Your `.env` sets `HOST=127.0.0.1`. Note that CloudCLI's own default is `0.0.0.0`, so if that line were lost, CloudCLI would listen on
  every interface.

**Probed from the Pi over Tailscale:** port 3001 (CloudCLI) and port 3100 (hub-helper) are unreachable; 443 through serve answers 200
as the owner.

**Other listeners on all interfaces:** Apple's AirPlay Receiver (5000 and 7000; 403 from the Pi), `rapportd` and Spotify. None are
the hub's.

**Known limit:** any program running as you on this Mac is trusted as "the desktop", including a command you let an agent run. It
could use the hub's API, approvals included, with `X-Hub: 1`. Codex's sandbox has no network. Claude's shell commands always ask
first, unless you allowed them yourself.

### M0 upstream (2026-12-06)

- `fix/codex-stop-process-group` was rebased onto upstream `main` (747a8e2f). It applied cleanly, and the branch is now on your public
  fork.
- **PR:** https://github.com/siteboon/claudecodeui/pull/1941.
- **Checks:** the fix's 8 tests pass, and typecheck and lint have nothing new.
  - The full server suite has 6 failures, all of which also fail on `main`. 4 only happen when the checkout is under `/tmp`; the other 2
    are the known macOS `/var` vs `/private/var` paths in `codex-cli.test.ts`.
- **Live:** a Codex `python3 … sleep` was gone 321 ms after Stop, and CloudCLI stayed up.
- **Not covered:** side questions, which run on the app-server.
- **Windows:** unchanged.
- **If it's merged upstream,** the next monthly merge brings it in, and `hub` no longer carries its own copy.

### Upstream merge: first run (2026-12-06)

- **What came in:** 8 upstream commits (747a8e2f), merged into a throwaway branch `throwaway/upstream-merge-2026-12-06`, in a
  separate worktree.
- **Conflicts:** none; upstream touched no file that `hub` changes.
- **Upstream's server changes:** only the terminal (shell) WebSocket, which hub-helper doesn't use. Everything else was CloudCLI's own
  UI (chat composer, sidebar, i18n).
- **Results on the merge:**
  - CloudCLI server tests: 1121 pass; the only failures are the 2 known `codex-cli` ones.
  - Typecheck, the 1335 client tests and the production build all pass.
  - Lint: 168 warnings, 0 errors. The 5 new warnings are in upstream's own files.
  - hub-helper: 121/121 tests pass.
  - hub-ui: typecheck and build pass, and the browser tests passed 33/33 three times.
- **Hub's use of CloudCLI's API:** nothing broke.
- **Not done:** `hub` hasn't taken the merge. Doing so needs a CloudCLI restart from the new build, which you do.

### Monthly: merge CloudCLI upstream

A Dot reminder, "Merge CloudCLI upstream", comes up on the 6th of each month at 10:00 (`monthly` was added to reminders for this). Then:

1. **Fetch.** `git fetch upstream`, then `git log --oneline hub..upstream/main` to see what's new. Note anything under `server/` that touches
   what hub-helper uses:
   - the chat socket (`chat.send`, `chat.subscribe`, `chat.abort`, `chat.permission-response`, `chats.changed`);
   - `/api/providers/sessions/running`, and the session and project routes;
   - the read-only `sessions` table (`provider_session_id`, `jsonl_path`);
   - `app_config.jwt_secret` and `users`;
   - `toolsSettings.allowedTools`;
   - `CLAUDE_TOOL_APPROVAL_TIMEOUT_MS`;
   - `HOST` (CloudCLI's default is `0.0.0.0`; keep `HOST=127.0.0.1` in `.env`).
2. **Merge on a throwaway branch,** never on `hub` first: `git worktree add -b throwaway/upstream-merge-YYYY-MM-DD ~/agent-hub-test/merge-check
   hub`, then `git merge upstream/main` there. Keep the worktree outside `/tmp`; some upstream tests treat `/tmp` as an allowed root and fail
   there.
3. **Conflicts:** list them. Only the M0 files should ever conflict (until #1941 is merged). Take upstream's side for anything that isn't
   ours.
4. **Install:** `npm ci` in the root, in `services/hub-helper` and in `apps/hub-ui`, using `agent-hub-dev/.local/node/bin` first on PATH.
5. **Run everything:**
   - CloudCLI: `npm test`, `npm run typecheck`, `npm run test:client`, `npm run build` and `npm run lint` (compare the warning count
     with `hub`'s).
   - hub-helper: `npx tsc --noEmit -p .` and `npm test`.
   - hub-ui: `npx tsc --noEmit -p .`, `npm run build`, then `npx playwright test` **3 times**.
   - Known failures: the 2 macOS path tests in `codex-cli.test.ts` (until upstream fixes them). Anything else is new.
6. **If all is green:** merge the throwaway branch into `hub` (a fast-forward), rebuild with `npm run build`, and restart CloudCLI
   with `npm run cloudcli:restart` in `services/hub-helper` (section 11). Restart hub-helper with `launchctl kickstart -k gui/$(id -u)/com.agent-hub.hub-helper`.
7. **After the restart, check it live:**
   - start a Claude chat from the phone and approve one tool;
   - stop a Codex run;
   - open Usage;
   - check Settings → This Mac.
8. **Clean up:** `git worktree remove --force ~/agent-hub-test/merge-check`, then delete the throwaway branch.
9. **Back up:** push `hub` to the private backup. Push to the public fork only after a personal-details scan, and with your OK.

### Plan usage failing gracefully (2026-12-06)

The Claude reading uses the SDK's `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`.

**Before this change:**
- An error already showed as "unavailable".
- **A reader that never settled had no time limit in the service itself;** only the SDK reader had its own 30 s.
- **The answer wasn't checked.** `utilization: "high"` would have shown as "ok" with a `NaN%` bar, and a `null` answer would have shown a
  raw JavaScript error as the reason.

**Now (`src/usage.ts`):**
- **The answer is checked against the expected shape** (zod, extra fields allowed). Anything else shows as "unavailable", with the
  reason "Claude answered in a shape Agent Hub doesn't recognise…", and logs a warning naming the fields involved.
- **The service has its own time limit** of 35 s (`claudeTimeoutMs`).
- **One reading at a time:** callers who ask while a reading is in progress share it, so a slow CLI starts once.
- **Failures are cached for 5 minutes,** like successes, so a hanging CLI doesn't slow every visit to Usage.

**Doesn't depend on it:**
- **The Board's plan-limit pause** reads the worker's own error text (`PLAN_LIMIT` in `dispatcher.ts`).
- **Dot's view and morning check** never read plan usage.
- **The rest of Usage** (the Codex card, API keys, "where it went") is built separately.

**Tests:**
- **3 unit tests** (`m5.test.ts`):
  - an error, including one with no message;
  - a reader that never answers, including two callers sharing one reading;
  - 8 bad shapes, plus one with extra fields that's accepted.
- **3 phone browser tests** (`e2e/phone-usage.spec.ts`), one per failure:
  - Usage shows "unavailable" with the reason, no bars, no `NaN`, and no sideways scrolling;
  - a worker that hits its plan limit still parks its card in Needs you;
  - Dot and the Inbox load with no errors.
- **Results:** hub-helper 124/124; browser tests 36/36, three times.
- **Live:** your real reading still passes the check.

### Fewer prompts, queued messages, quieter Telegram (2026-12-06)

From using the hub. Your choices: A (always allow) and B (hub auto) and C (Claude auto) all offered; a 5-minute ping delay;
both "always allow" scopes.

- **Always allow** (`approvals/policy.ts`, `rules.ts`, migration 006). Next to Allow once, in the Inbox and in the chat:
  "Always allow in this chat" and "Always allow everywhere". A rule names each command by its prefix (`Bash(git diff:*)`;
  two words for git, npm, gh and similar, never just `git`), or a folder for file tools. The hub answers matching prompts
  itself and sends the rules with every message as Claude `allowedTools`. Never offered for gated commands: pushes, GitHub
  writes, installs and package runners, publishing, network tools, sudo and system tools, inline code (`-c`, `-e`,
  `$(...)`), history-destroying git, and writes outside the folder (following `cd`). Settings → Remembered permissions
  lists and forgets them.
- **Auto · hub checks** (`hub_auto`): CloudCLI runs the session as `default`; the hub allows what isn't gated and files in
  the folder, and asks for the rest. It judges command text, so a script the agent writes and runs isn't checked: a
  convenience, not a lock (the picker says so).
- **Claude auto**: Claude Code's own `auto` mode is now offered for chats (not boards). The hub can't stop anything in it.
- **Messages while the agent works**: Claude takes them into its running turn (`chat.steer`). Codex can't, so they wait in
  `queued_messages` and go together when the run ends; held after Stop or while an approval waits ("Send now").
  Changing CloudCLI to steer Codex would mean moving Codex onto its app-server: a large core change, not done.
- **Telegram**: approval pings wait 5 minutes (Settings: 0–15) and go only if the approval is still open and no focused
  hub page sent its 30-second "I'm here" in the last minute. Once per approval. Questions, reviews and reminders are
  unchanged.
- **"Approved from phone"** is now told by the browser (user agent), not by arriving through Tailscale: the Mac's Dock
  app uses the Tailscale address too.
- **Pictures** you send show in your message straight away (uploads get a `/api/chat-images` URL).
