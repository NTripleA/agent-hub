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
  approvalTimeoutMinutesMax: number;
  keepAwake: KeepAwakeState;
  telegram: { configured: boolean };
};

export type HealthResponse = {
  ok: boolean;
  cloudcli: { url: string; socketConnected: boolean; approvalTimeoutMinutes: number; configStale: boolean };
  approvalTimeoutMinutes: number;
  telegramConfigured: boolean;
  openInbox: number;
  keepAwake: KeepAwakeState;
};

/** Messages on `WS /api/events`. Payloads carry ids only; clients refetch. */
export type HubChange =
  | { type: 'hello'; openCount: number }
  | { type: 'approval.changed'; id: string; status: string }
  | { type: 'inbox.changed'; id: string; openCount: number }
  | { type: 'card.changed'; id: string }
  | { type: 'thread.changed'; id: string }
  | { type: 'settings.changed' };

export type ApiError = { error: { code: string; message: string } };
