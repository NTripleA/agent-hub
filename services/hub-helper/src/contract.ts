/**
 * Response shapes of hub-helper's API, shared with hub-ui (BUILD-PLAN.md
 * section 3). Types only: hub-ui imports this file, so it must not import
 * anything that runs in Node.
 */

export type InboxKind = 'approval' | 'review' | 'question' | 'error';
export type InboxCategory = 'media' | 'listing' | 'code' | 'other';
export type InboxStatus = 'open' | 'snoozed' | 'resolved';
export type InboxResolution = 'approved' | 'sent_back' | 'dismissed' | 'superseded';
export type ApprovalStatus = 'live' | 'interrupting' | 'waiting' | 'resuming' | 'done' | 'rejected' | 'expired' | 'cancelled';
export type Agent = 'claude' | 'codex';

/** One row of `GET /api/inbox`. */
export type InboxListItem = {
  id: string;
  kind: InboxKind;
  category: InboxCategory;
  title: string;
  subtitle: string | null;
  status: InboxStatus;
  snoozed_until: string | null;
  resolution: InboxResolution | null;
  created_at: string;
  resolved_at: string | null;
  card_id: string | null;
  thread_id: string | null;
  approval_id: string | null;
  approval_status: ApprovalStatus | null;
  approval_summary: string | null;
  tool_name: string | null;
  agent: Agent | null;
  timeout_at: string | null;
};

export type InboxCounts = Record<'all' | InboxCategory, number>;

export type InboxListResponse = {
  items: InboxListItem[];
  /** Open items only: the nav badge. */
  openCount: number;
  /** Per category, for the items in this listing's status filter. */
  counts: InboxCounts;
};

export type InboxStep = { ok: boolean; text: string };

export type InboxMedia = {
  id: string;
  ordinal: number;
  mime: string;
  bytes: number;
  duration_ms: number | null;
  width: number | null;
  height: number | null;
  /** File name only, never the folder. */
  name: string;
  url: string;
};

export type ApprovalView = {
  id: string;
  agent: Agent;
  source: 'live_prompt' | 'agent_request';
  tool_name: string;
  /** The exact input the agent asked to run, parsed. */
  input: unknown;
  summary: string;
  reason: string | null;
  status: ApprovalStatus;
  received_at: string;
  timeout_at: string | null;
  decision: 'allow' | 'deny' | null;
  decided_via: string | null;
  feedback: string | null;
  /** What "Always allow" would remember; null when it isn't offered (pushes, uploads, installs, Codex, decided). */
  remember: { rules: string[] } | null;
  /** Why "Always allow" isn't offered for this one (it's gated), when that's the reason. */
  rememberBlocked: string | null;
  /** Claude asked you to choose (AskUserQuestion): the questions and their options. */
  questions: AskedQuestion[] | null;
  /** Output of a command the hub ran (Codex), parsed. */
  result: { exitCode: number | null; signal: string | null; stdout: string; stderr: string; timedOut: boolean; error?: string } | null;
  interrupted_at: string | null;
  decided_at: string | null;
};

export type InboxDetail = {
  item: Omit<InboxListItem, 'approval_status' | 'approval_summary' | 'tool_name' | 'agent' | 'timeout_at'> & {
    body_md: string | null;
    primary_label: string | null;
    feedback: string | null;
    steps: InboxStep[];
    cloudcli_session_id: string | null;
    /** Your decision is recorded but waits for the agent's current turn to end before it's sent. */
    outbox_pending: boolean;
  };
  approval: ApprovalView | null;
  media: InboxMedia[];
  /** Where the work happens: thread title and folder name (no full path), when known. */
  context: { threadTitle: string | null; folderName: string | null; cardKey: string | null };
};

export type Peaks = { durationMs: number; peaks: number[] };

export type KeepAwakeState = { enabled: boolean; active: boolean; problem: string | null };

export type SettingsResponse = {
  approvalTimeoutMinutes: number;
  /** Chats lists sessions from these folders and below; empty means every folder CloudCLI knows. */
  chatImportRoots: string[];
  approvalTimeoutMinutesMax: number;
  keepAwake: KeepAwakeState;
  telegram: { configured: boolean; enabled: boolean; detail: 'titles' | 'minimal'; approvalDelayMinutes: number };
  dot: DotSettings;
};

export type PowerState = {
  source: 'ac' | 'battery' | 'unknown';
  batteryPercent: number | null;
  lidClosed: boolean | null;
  externalDisplays: number | null;
  keepAwakeActive: boolean;
  /** Would closing the lid put the Mac to sleep now? null when it can't tell. */
  lidCloseSleeps: boolean | null;
  /** In plain words, what that means for phone approvals. */
  verdict: string;
  checkedAt: string;
};

export type HealthResponse = {
  ok: boolean;
  cloudcli: { url: string; socketConnected: boolean; approvalTimeoutMinutes: number; configStale: boolean };
  approvalTimeoutMinutes: number;
  telegramConfigured: boolean;
  openInbox: number;
  keepAwake: KeepAwakeState;
  power?: PowerState;
};

// ── Chats (M3) ──────────────────────────────────────────────────────────────

export type FolderKind = 'repo' | 'folder' | 'loose';

/** One chat in the folder list: a hub thread, or a CloudCLI session the hub hasn't adopted yet. */
export type ChatListItem = {
  /** The session to open: a thread's active session, or the bare session. */
  sessionId: string;
  threadId: string | null;
  title: string;
  agent: Agent;
  lastActivity: string;
  running: boolean;
  /** Open inbox items for this chat. */
  needsYou: number;
};

export type ChatFolder = {
  /** Real path; null for "No folder". */
  folder: string | null;
  name: string;
  kind: FolderKind;
  missing: boolean;
  /** Pinned folders stay on top. */
  pinned: boolean;
  chats: ChatListItem[];
};

/** How Chats orders folders (and the chats in them): newest activity first, or by name. Pinned folders lead either way. */
export type ChatSort = 'recent' | 'az';

export type ChatListResponse = { folders: ChatFolder[]; importRoots: string[]; hiddenCount: number; sort: ChatSort };

/** A chat hidden from the list (archived in CloudCLI): it can come back, or be deleted. */
export type HiddenChat = { sessionId: string; title: string; agent: Agent; folder: string | null; folderName: string; hiddenAt: string | null };

export type PermissionModeOption = { value: string; label: string; description: string };

export type CatalogAgent = {
  agent: Agent;
  label: string;
  models: Array<{ value: string; label: string; description: string; efforts: string[]; defaultEffort: string | null }>;
  permissionModes: PermissionModeOption[];
  defaultPermissionMode: string;
  supportsClearContext: boolean;
  /** Which plan pays for this agent, from its login; null when CloudCLI can't tell. */
  billedTo: { label: string; detail: string | null; known: boolean };
};

export type CatalogResponse = { agents: CatalogAgent[] };

export type Selection = { model: string | null; effort: string | null; permissionMode: string };

export type ChatSessionInfo = {
  sessionId: string;
  ordinal: number;
  agent: Agent;
  selection: Selection;
  startedFromHandoffId: string | null;
  createdAt: string;
  /** False when the folder has its own .mcp.json, so the hub tools aren't there. */
  hubTools: boolean;
};

export type HandoffStatus = 'drafting' | 'ready' | 'sent' | 'discarded' | 'failed';

export type HandoffView = {
  id: string;
  direction: 'forward' | 'return';
  fromSessionId: string;
  fromAgent: Agent;
  toSessionId: string | null;
  toAgent: Agent;
  summary: string;
  editedByUser: boolean;
  status: HandoffStatus;
  error: string | null;
  createdAt: string;
  sentAt: string | null;
};

/** An approval in this chat, for the timeline. */
export type ChatApprovalMarker = {
  id: string;
  sessionId: string;
  itemId: string | null;
  agent: Agent;
  summary: string;
  status: ApprovalStatus;
  source: 'live_prompt' | 'agent_request';
  receivedAt: string;
  interruptedAt: string | null;
  decidedAt: string | null;
  decision: 'allow' | 'deny' | null;
  decidedVia: string | null;
  /** What "Always allow" would remember; null when it isn't offered. */
  remember: { rules: string[] } | null;
  /** Why "Always allow" isn't offered for this one (it's gated), when that's the reason. */
  rememberBlocked: string | null;
  /** Claude asked you to choose (AskUserQuestion): the questions and their options. */
  questions: AskedQuestion[] | null;
};

export type AskedQuestion = { question: string; header: string; options: Array<{ label: string; description: string }>; multiSelect: boolean };

/** A remembered permission (Settings → Remembered permissions). */
export type PermissionRuleView = { id: string; scope: 'thread' | 'global'; rule: string; createdAt: string; threadTitle: string | null };

/** "Always allow": just this chat, or every hub chat. */
export type RememberScope = 'thread' | 'global';

export type ScheduledView = { id: string; content: string; scheduledFor: string; status: string };

export type RunState = { running: boolean; background: boolean; canInterrupt: boolean };

/** `GET /api/chats/:sessionId`: everything the thread view needs besides history. */
export type ChatView = {
  sessionId: string;
  title: string;
  folder: string | null;
  folderName: string;
  thread: {
    id: string;
    activeSessionId: string;
    sessions: ChatSessionInfo[];
    handoffs: HandoffView[];
    approvals: ChatApprovalMarker[];
  } | null;
  /** The session you'd send to. For a thread, its active session. */
  agent: Agent;
  selection: Selection;
  run: RunState;
  tokens: { used: number; total: number } | null;
  scheduled: ScheduledView[];
  /** Messages written while the agent worked, sent together when its run ends (held after a Stop). */
  queued: QueuedView[];
};

export type QueuedView = { id: string; content: string; attachments: number; createdAt: string };

/** How a message went: straight in, into the running turn (Claude reads it at its next step), or queued for the run's end. */
export type Delivery = 'sent' | 'steered' | 'queued';

export type ChatMessage = {
  id: string;
  sessionId: string;
  timestamp: string;
  kind: string;
  role?: 'user' | 'assistant';
  content?: string;
  model?: string;
  toolName?: string;
  toolInput?: unknown;
  toolId?: string;
  toolResult?: { content?: string; isError?: boolean };
  contextCleared?: boolean;
  isCompactSummary?: boolean;
  files?: Array<{ name?: string; path?: string }>;
  /** Pictures sent with the message, as hub URLs (`/api/chat-images/<id>`). */
  images?: string[];
  seq?: number;
  /** Live `status` events: the token budget. */
  tokenBudget?: { used?: number; total?: number };
  text?: string;
  status?: string;
  aborted?: boolean;
  success?: boolean;
  error?: unknown;
};

export type ChatHistory = { messages: ChatMessage[]; total: number; hasMore: boolean; offset: number };

export type AttachmentRecord = { path: string; name: string; mimeType: string; size: number;
  /** A picture's hub URL (`/api/chat-images/<id>`), so your message shows it right after sending. */
  previewUrl?: string };

// ── Board (M4) ──────────────────────────────────────────────────────────────

export type BoardRole = 'orchestrator' | 'spec' | 'build' | 'review' | 'research';
export type StageRole = Exclude<BoardRole, 'orchestrator'>;
export type CardColumn = 'draft' | 'ready' | 'picked_up' | 'needs_you' | 'done';
export type NeedsYouReason = 'approval' | 'review' | 'question' | 'error' | 'plan_limit';

export type RoleConfig = {
  role: BoardRole;
  agent: Agent;
  /** null: the agent's default model. */
  model: string | null;
  effort: string | null;
  /** `board_rules` (Claude: ask, except for the allowlist), or a CloudCLI mode the hub offers. */
  permissionMode: string;
  /** Tools pre-allowed under "Board rules". Never the shell. */
  allowedTools: string[];
};

export type BoardSummary = { id: string; name: string; folder: string; cardPrefix: string; running: number; needsYou: number };

export type BoardDecision = { id: number; text: string; sourceCardKey: string | null; createdAt: string };

export type BoardDetail = BoardSummary & {
  instructions: string;
  contextPaths: string[];
  approvableScripts: string[];
  maxWorkers: number;
  gateBeforePush: boolean;
  gateBeforeExternal: boolean;
  autoBuildAfterSpec: boolean;
  rememberDecisions: boolean;
  onPlanLimit: 'pause' | 'other_agent';
  /** The orchestrator's chat, once you've written to it. */
  orchestratorSessionId: string | null;
  roles: RoleConfig[];
  decisions: BoardDecision[];
  /** Tools a role may pre-allow under "Board rules". */
  allowableTools: string[];
};

export type CardView = {
  id: string;
  key: string;
  title: string;
  body: string;
  column: CardColumn;
  position: number;
  pipeline: StageRole[];
  stageIndex: number;
  deps: Array<{ id: string; key: string; title: string; done: boolean }>;
  /** The card's current session, to open in Chats. */
  sessionId: string | null;
  /** Working now (picked up): which role, agent and model. */
  current: { role: StageRole; agent: Agent; model: string | null; attempt: number } | null;
  /** Who takes the next stage (ready and draft cards). */
  next: { role: StageRole; agent: Agent } | null;
  needsYouReason: NeedsYouReason | null;
  needsYouDetail: string | null;
  /** The open inbox item for this card, if any. */
  openItemId: string | null;
  lastSummary: string | null;
  stageStartedAt: string | null;
  /** Stages already done, for the Done column ("built Codex · reviewed Claude"). */
  doneStages: Array<{ role: StageRole; agent: Agent }>;
  createdBy: 'user' | 'orchestrator' | 'dot';
  createdAt: string;
  updatedAt: string;
  doneAt: string | null;
};

export type CardEvent = { id: number; at: string; actor: 'user' | 'orchestrator' | 'worker' | 'helper'; kind: string; detail: Record<string, unknown> };

export type BoardResponse = { board: BoardDetail; cards: CardView[] };

// ── Dot (M5) ────────────────────────────────────────────────────────────────

export type Repeat = 'daily' | 'weekdays' | 'weekly' | 'monthly';

export type ReminderView = { id: string; text: string; dueAt: string; repeat: Repeat | null; createdBy: 'user' | 'dot' | 'orchestrator'; deferredByQuietHours: boolean };

export type DotSettings = {
  /** Dot's own folder (its memory lives there as plain files). */
  folder: string;
  model: string | null;
  effort: string | null;
  /** Local "HH:MM"; null means no quiet hours. */
  quietStart: string | null;
  quietEnd: string | null;
  morningEnabled: boolean;
  morningAt: string;
  /** Empty: every board. */
  watchedBoards: string[];
};

export type DotView = {
  sessionId: string | null;
  settings: DotSettings;
  /** "Watching 2 boards · next check 7:00 AM". */
  statusLine: string;
  nextCheckAt: string | null;
  watchedBoards: Array<{ id: string; name: string }>;
  needsYou: Array<{ id: string; title: string; subtitle: string | null; status: 'open' | 'snoozed'; snoozedUntil: string | null; createdAt: string }>;
  working: Array<{ cardId: string; key: string; title: string; boardId: string; boardName: string; agent: Agent | null; stageStartedAt: string | null }>;
  scheduled: ReminderView[];
  doneToday: Array<{ kind: 'card' | 'item' | 'reminder'; id: string; title: string; at: string }>;
};

// ── Usage (M5) ──────────────────────────────────────────────────────────────

export type PlanWindow = { label: string; percent: number | null; resetsAt: string | null };

export type PlanUsage = {
  source: 'claude_plan' | 'codex_plan';
  label: string;
  /** ok: fresh. stale: the newest reading is older than 6 h (Codex: from its last run). unavailable: see reason. */
  status: 'ok' | 'stale' | 'unavailable';
  plan: string | null;
  asOf: string | null;
  windows: PlanWindow[];
  reason: string | null;
};

export type UsageRow = { key: string; label: string; claudeTokens: number; codexTokens: number; claudeShare: number | null; codexShare: number | null };

export type UsageResponse = {
  plans: PlanUsage[];
  period: 'week' | 'month';
  /** Token shares among sessions run through Agent Hub: estimates, not what the plans count. */
  rows: UsageRow[];
  totals: { claudeTokens: number; codexTokens: number };
  apiSpend: { status: 'not_connected'; reason: string };
  updatedAt: string;
};

export type AccountsResponse = {
  agents: Array<{ agent: Agent; label: string; installed: boolean; version: string | null; billedTo: string; detail: string | null; known: boolean }>;
};

/** Messages on `WS /api/events`. Payloads carry ids only; clients refetch. */
export type HubChange =
  | { type: 'hello'; openCount: number }
  | { type: 'approval.changed'; id: string; status: string }
  | { type: 'inbox.changed'; id: string; openCount: number }
  | { type: 'card.changed'; id: string }
  | { type: 'board.changed'; id: string }
  | { type: 'dot.changed' }
  | { type: 'thread.changed'; id: string }
  | { type: 'settings.changed' }
  | { type: 'chats.changed' }
  | { type: 'handoff.changed'; id: string; threadId: string }
  /** A live event of a session this socket watches (`{type:'watch', sessionIds}`). */
  | { type: 'session.event'; sessionId: string; event: ChatMessage };

/** What a client may send on `WS /api/events`. */
export type ClientFrame = { type: 'watch'; sessionIds: string[] }
  /** A focused hub page says you're there (every 30 s): Telegram holds approval pings meanwhile. */
  | { type: 'presence' };

export type ApiError = { error: { code: string; message: string } };
