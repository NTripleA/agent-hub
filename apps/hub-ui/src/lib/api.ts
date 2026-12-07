/**
 * hub-helper API client. Same origin only (dev proxies /api to hub-helper).
 * Every change carries `X-Hub: 1`, which hub-helper requires so that a page
 * on another site can't approve anything (BUILD-PLAN.md section 1).
 */
import type {
  AccountsResponse, Agent, ApiError, AttachmentRecord, DotSettings, DotView, ReminderView, Repeat, UsageResponse, BoardDetail, BoardResponse, BoardSummary, CardColumn, CardEvent, CardView, CatalogResponse, ChatHistory,
  ChatListResponse, ChatSort, ChatView, Delivery, HandoffView, HiddenChat, PermissionRuleView, RememberScope, HealthResponse, InboxCategory, InboxDetail, InboxListResponse, Peaks, RoleConfig, ScheduledView, Selection,
  SettingsResponse, StageRole,
} from '@contract';

export class ApiFailure extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'ApiFailure';
  }
}

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

async function request<T>(method: Method, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      signal,
      credentials: 'same-origin',
      cache: 'no-store',
      // A DELETE has no body, so it says nothing about JSON (hub-helper refuses an empty JSON body).
      headers: method === 'GET' ? {} : method === 'DELETE' && body === undefined ? { 'x-hub': '1' } : { 'content-type': 'application/json', 'x-hub': '1' },
      ...(method === 'GET' || (method === 'DELETE' && body === undefined) ? {} : { body: JSON.stringify(body ?? {}) }),
    });
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      throw error;
    }
    throw new ApiFailure(0, 'OFFLINE', 'Can’t reach hub-helper. Is it running?');
  }
  return parse<T>(response);
}

async function parse<T>(response: Response): Promise<T> {
  const text = await response.text();
  let data: unknown = null;
  try {
    data = text ? (JSON.parse(text) as unknown) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    const error = (data as ApiError | null)?.error;
    throw new ApiFailure(response.status, error?.code ?? 'HTTP', error?.message ?? `HTTP ${response.status}`);
  }
  return data as T;
}

export type ListStatus = 'active' | 'resolved';

export const api = {
  inbox: (status: ListStatus, category: InboxCategory | null, signal?: AbortSignal) =>
    request<InboxListResponse>('GET', `/api/inbox?status=${status}${category ? `&category=${category}` : ''}`, undefined, signal),
  item: (id: string, signal?: AbortSignal) => request<InboxDetail>('GET', `/api/inbox/${encodeURIComponent(id)}`, undefined, signal),
  approve: (id: string, feedback: string, remember?: RememberScope) =>
    request<{ ok: true }>('POST', `/api/inbox/${encodeURIComponent(id)}/approve`, { ...(feedback ? { feedback } : {}), ...(remember ? { remember } : {}) }),
  sendBack: (id: string, feedback: string) => request<{ ok: true }>('POST', `/api/inbox/${encodeURIComponent(id)}/send-back`, { feedback }),
  snooze: (id: string, until: Date) => request<{ ok: true }>('POST', `/api/inbox/${encodeURIComponent(id)}/snooze`, { until: until.toISOString() }),
  peaks: (mediaId: string, signal?: AbortSignal) => request<Peaks>('GET', `/api/media/${encodeURIComponent(mediaId)}/peaks`, undefined, signal),
  settings: () => request<SettingsResponse>('GET', '/api/settings'),
  updateSettings: (patch: {
    approvalTimeoutMinutes?: number; keepAwake?: boolean; chatImportRoots?: string[]; telegramEnabled?: boolean; telegramDetail?: 'titles' | 'minimal';
    telegramApprovalDelayMinutes?: number;
    dot?: Partial<DotSettings>;
  }) => request<SettingsResponse>('PATCH', '/api/settings', patch),
  testTelegram: () => request<{ sent: boolean; error: string | null }>('POST', '/api/settings/telegram/test'),
  health: (signal?: AbortSignal) => request<HealthResponse>('GET', '/api/health', undefined, signal),

  // ── Chats ──
  chats: (query: string, signal?: AbortSignal) => request<ChatListResponse>('GET', `/api/chats?q=${encodeURIComponent(query)}`, undefined, signal),
  catalog: (signal?: AbortSignal) => request<CatalogResponse>('GET', '/api/chats/catalog', undefined, signal),
  pinFolder: (folder: string | null, pinned: boolean) => request<{ pinned: string[] }>('PUT', '/api/chats/pins', { folder, pinned }),
  setChatSort: (sort: ChatSort) => request<{ sort: ChatSort }>('PUT', '/api/chats/sort', { sort }),
  hiddenChats: (signal?: AbortSignal) => request<{ chats: HiddenChat[] }>('GET', '/api/chats/hidden', undefined, signal),
  hideChats: (sessionIds: string[]) => request<{ hidden: number }>('POST', '/api/chats/hide', { sessionIds }),
  unhideChats: (sessionIds: string[]) => request<{ restored: number }>('POST', '/api/chats/unhide', { sessionIds }),
  deleteChats: (sessionIds: string[]) => request<{ deleted: number }>('POST', '/api/chats/delete', { sessionIds }),
  chat: (sessionId: string, signal?: AbortSignal) => request<ChatView>('GET', `/api/chats/${encodeURIComponent(sessionId)}`, undefined, signal),
  history: (sessionId: string, limit: number, offset: number, signal?: AbortSignal) =>
    request<ChatHistory>('GET', `/api/chats/${encodeURIComponent(sessionId)}/messages?limit=${limit}&offset=${offset}`, undefined, signal),
  newChat: (input: { folder: string | null; agent: Agent; model?: string; effort?: string; permissionMode?: string; message: string; attachments: AttachmentRecord[] }) =>
    request<{ cloudcliSessionId: string; threadId: string }>('POST', '/api/chats', input),
  send: (sessionId: string, input: { content: string; attachments: AttachmentRecord[]; force?: boolean; selection?: Selection; queue?: boolean }) =>
    request<{ sessionId: string; threadId: string; delivery: Delivery }>('POST', `/api/chats/${encodeURIComponent(sessionId)}/messages`, {
      ...input, attachments: input.attachments.map(({ previewUrl: _previewUrl, ...file }) => file) }),
  cancelQueued: (id: string) => request<{ ok: true }>('DELETE', `/api/chats/queued/${encodeURIComponent(id)}`),
  sendQueued: (sessionId: string) => request<{ ok: true }>('POST', `/api/chats/${encodeURIComponent(sessionId)}/queue/send`),
  stop: (sessionId: string) => request<{ ok: true }>('POST', `/api/chats/${encodeURIComponent(sessionId)}/stop`),
  setSelection: (sessionId: string, selection: Selection) => request<Selection>('PUT', `/api/chats/${encodeURIComponent(sessionId)}/selection`, selection),
  clearContext: (sessionId: string) => request<{ ok: true }>('POST', `/api/chats/${encodeURIComponent(sessionId)}/clear-context`),
  schedule: (sessionId: string, content: string, at: Date) =>
    request<ScheduledView>('POST', `/api/chats/${encodeURIComponent(sessionId)}/scheduled`, { content, at: at.toISOString() }),
  cancelScheduled: (id: string) => request<{ ok: true }>('DELETE', `/api/chats/scheduled/${encodeURIComponent(id)}`),
  startHandoff: (sessionId: string, toAgent: Agent, selection: Selection) =>
    request<HandoffView>('POST', `/api/chats/${encodeURIComponent(sessionId)}/handoffs`, { toAgent, ...selection }),
  editHandoff: (id: string, summary: string) => request<HandoffView>('PUT', `/api/handoffs/${encodeURIComponent(id)}`, { summary }),
  sendHandoff: (id: string) => request<{ sessionId: string; handoff: HandoffView }>('POST', `/api/handoffs/${encodeURIComponent(id)}/send`),
  discardHandoff: (id: string) => request<HandoffView>('POST', `/api/handoffs/${encodeURIComponent(id)}/discard`),
  answerPrompt: (approvalId: string, allow: boolean, remember?: RememberScope) =>
    request<unknown>('POST', `/api/approvals/${encodeURIComponent(approvalId)}/answer`, { allow, ...(remember ? { remember } : {}) }),
  answerQuestions: (approvalId: string, answers: Record<string, string>) =>
    request<unknown>('POST', `/api/approvals/${encodeURIComponent(approvalId)}/questions`, { answers }),
  permissionRules: (signal?: AbortSignal) => request<{ rules: PermissionRuleView[] }>('GET', '/api/permission-rules', undefined, signal),
  forgetRule: (id: string) => request<{ ok: true }>('DELETE', `/api/permission-rules/${encodeURIComponent(id)}`),
  // ── Board ──
  boards: (signal?: AbortSignal) => request<BoardSummary[]>('GET', '/api/boards', undefined, signal),
  newBoard: (input: { name: string; folder: string; cardPrefix?: string }) => request<BoardDetail>('POST', '/api/boards', input),
  board: (id: string, signal?: AbortSignal) => request<BoardResponse>('GET', `/api/boards/${encodeURIComponent(id)}`, undefined, signal),
  updateBoard: (id: string, patch: Partial<{
    name: string; instructions: string; contextPaths: string[]; approvableScripts: string[]; maxWorkers: number; autoBuildAfterSpec: boolean;
    rememberDecisions: boolean; onPlanLimit: 'pause' | 'other_agent'; roles: RoleConfig[];
  }>) => request<BoardDetail>('PATCH', `/api/boards/${encodeURIComponent(id)}`, patch),
  archiveBoard: (id: string) => request<{ ok: true }>('DELETE', `/api/boards/${encodeURIComponent(id)}`),
  forgetDecision: (boardId: string, decisionId: number) => request<{ ok: true }>('DELETE', `/api/boards/${encodeURIComponent(boardId)}/decisions/${decisionId}`),
  newCard: (boardId: string, input: { title: string; body?: string; pipeline?: StageRole[]; deps?: string[]; column?: 'draft' | 'ready' }) =>
    request<CardView>('POST', `/api/boards/${encodeURIComponent(boardId)}/cards`, input),
  updateCard: (id: string, patch: Partial<{ title: string; body: string; pipeline: StageRole[]; deps: string[]; column: CardColumn; position: number }>) =>
    request<CardView>('PATCH', `/api/cards/${encodeURIComponent(id)}`, patch),
  deleteCard: (id: string) => request<{ ok: true }>('DELETE', `/api/cards/${encodeURIComponent(id)}`),
  cardEvents: (id: string, signal?: AbortSignal) => request<CardEvent[]>('GET', `/api/cards/${encodeURIComponent(id)}/events`, undefined, signal),
  messageOrchestrator: (boardId: string, content: string, attachments: AttachmentRecord[], force = false) =>
    request<{ sessionId: string }>('POST', `/api/boards/${encodeURIComponent(boardId)}/orchestrator`, { content, attachments, force }),

  // ── Dot, Usage, Accounts ──
  dot: (signal?: AbortSignal) => request<DotView>('GET', '/api/dot', undefined, signal),
  messageDot: (content: string, attachments: AttachmentRecord[]) => request<{ sessionId: string }>('POST', '/api/dot/messages', { content, attachments }),
  morningCheck: () => request<{ sessionId: string }>('POST', '/api/dot/morning-check'),
  addReminder: (text: string, at: Date, repeat: Repeat | null) => request<ReminderView>('POST', '/api/schedules', { text, at: at.toISOString(), repeat }),
  cancelReminder: (id: string) => request<{ ok: true }>('DELETE', `/api/schedules/${encodeURIComponent(id)}`),
  usage: (period: 'week' | 'month', refresh = false, signal?: AbortSignal) =>
    request<UsageResponse>('GET', `/api/usage?period=${period}${refresh ? '&refresh=1' : ''}`, undefined, signal),
  accounts: (signal?: AbortSignal) => request<AccountsResponse>('GET', '/api/accounts', undefined, signal),

  /** Sends the file as the raw body; hub-helper hands it to CloudCLI's attachment store. */
  upload: async (file: File): Promise<AttachmentRecord> => {
    let response: Response;
    try {
      response = await fetch('/api/attachments', {
        method: 'POST', credentials: 'same-origin', body: file,
        headers: { 'content-type': 'application/octet-stream', 'x-hub': '1', 'x-file-name': encodeURIComponent(file.name), 'x-file-type': file.type || 'application/octet-stream' },
      });
    } catch {
      throw new ApiFailure(0, 'OFFLINE', 'Can’t reach hub-helper. Is it running?');
    }
    return parse<AttachmentRecord>(response);
  },
};

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
