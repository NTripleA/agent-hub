import type { CloudCliTokens } from './credentials.js';

export class CloudCliError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = 'CloudCliError';
  }
}

export type RunningSession = {
  sessionId: string;
  provider: string;
  startedAt: number;
  lastSeq: number;
  background?: boolean;
  canInterrupt?: boolean;
};

export type SessionDetails = {
  sessionId: string;
  provider: string;
  summary: string;
  project: { path: string; displayName: string; fullPath?: string } | null;
  lastActivity?: string;
};

/** One row of `GET /api/projects` (a folder CloudCLI knows, with its newest sessions). */
export type CloudCliProject = { projectId: string; path: string; fullPath: string; displayName: string };

/** One row of `GET /api/providers/sessions/recent`. */
export type RecentSession = {
  sessionId: string;
  provider: string;
  projectId: string | null;
  projectDisplayName?: string;
  sessionTitle: string;
  lastActivity: string;
};

/** One row of `GET /api/providers/sessions/archived`. Its title is the custom name, or else the session id. */
export type ArchivedSession = {
  sessionId: string;
  provider: string;
  projectPath: string | null;
  sessionTitle: string;
  lastActivity: string | null;
};

/** CloudCLI's normalized history row or live event (server/shared/types.ts, NormalizedMessage). */
export type HistoryMessage = {
  id: string;
  sessionId: string;
  timestamp: string;
  provider: string;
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
  files?: unknown;
  images?: unknown;
  [key: string]: unknown;
};

export type HistoryPage = {
  messages: HistoryMessage[];
  total: number;
  hasMore: boolean;
  offset: number;
  limit: number | null;
  tokenUsage?: TokenUsage | null;
};

export type TokenUsage = { used: number; total: number };

export type ModelOption = { value: string; label: string; description?: string; effort?: { default: string; values: Array<{ value: string; description?: string }> } };

export type ProviderCapabilities = { provider: string; permissionModes: string[]; defaultPermissionMode: string; supportsContextClearing?: boolean; supportsFiles?: boolean };

export type AuthStatus = { installed: boolean; authenticated: boolean; email: string | null; method: string | null; error?: string };

export type StoredAttachment = { path: string; name?: string; mimeType?: string; size?: number };

export type ScheduledMessage = { id: string; sessionId: string; content: string; scheduledFor: string; status?: string; [key: string]: unknown };

/** The REST calls hub-helper makes to CloudCLI (all verified in API-SPIKE.md). */
export class CloudCliRest {
  constructor(private readonly baseUrl: string, private readonly tokens: CloudCliTokens) {}

  async request<T>(method: string, pathname: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${pathname}`, {
        method,
        headers: {
          authorization: `Bearer ${this.tokens.get()}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new CloudCliError(0, `CloudCLI is unreachable at ${this.baseUrl}: ${(error as Error).message}`);
    }
    const text = await response.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!response.ok) {
      const error = (json as { error?: unknown } | null)?.error;
      const message = typeof error === 'string' ? error : (error as { message?: string } | undefined)?.message ?? `HTTP ${response.status}`;
      const code = typeof error === 'object' && error ? (error as { code?: string }).code : undefined;
      throw new CloudCliError(response.status, `${method} ${pathname}: ${message}`, code);
    }
    // Provider routes wrap results as { success, data }; auth and project routes don't.
    return (json && typeof json === 'object' && 'data' in json && 'success' in json ? (json as { data: unknown }).data : json) as T;
  }

  currentUser() {
    return this.request<{ user: { id: number; username: string } }>('GET', '/api/auth/user');
  }

  async running(): Promise<RunningSession[]> {
    return (await this.request<{ sessions: RunningSession[] }>('GET', '/api/providers/sessions/running')).sessions;
  }

  session(sessionId: string) {
    return this.request<SessionDetails>('GET', `/api/providers/sessions/${encodeURIComponent(sessionId)}`);
  }

  activeModel(provider: string, sessionId: string) {
    return this.request<{ model: string | null; effort: string | null; permissionMode: string | null }>(
      'GET', `/api/providers/${encodeURIComponent(provider)}/sessions/${encodeURIComponent(sessionId)}/active-model`);
  }

  createSession(input: { provider: string; projectPath: string; initialMessage: string; model?: string; effort?: string; permissionMode?: string }) {
    return this.request<{ sessionId: string }>('POST', '/api/providers/sessions', input);
  }

  projects() {
    return this.request<CloudCliProject[]>('GET', '/api/projects');
  }

  /** Every session CloudCLI lists, newest first (it pages at 100). */
  async recentSessions(max = 1000): Promise<RecentSession[]> {
    const all: RecentSession[] = [];
    for (let offset = 0; offset < max; offset += 100) {
      const page = await this.request<{ conversations: RecentSession[]; hasMore: boolean }>(
        'GET', `/api/providers/sessions/recent?limit=100&offset=${offset}`);
      all.push(...page.conversations);
      if (!page.hasMore) {
        break;
      }
    }
    return all;
  }

  /** Hides a session from CloudCLI's lists; restorable (CloudCLI calls it archiving). */
  archiveSession(sessionId: string) {
    return this.request<unknown>('DELETE', `/api/providers/sessions/${encodeURIComponent(sessionId)}`);
  }

  /** Deletes a session for good: its row and every transcript file it has lived in. */
  deleteSession(sessionId: string) {
    return this.request<unknown>('DELETE', `/api/providers/sessions/${encodeURIComponent(sessionId)}?force=true&deletedFromDisk=true`);
  }

  restoreSession(sessionId: string) {
    return this.request<unknown>('POST', `/api/providers/sessions/${encodeURIComponent(sessionId)}/restore`, {});
  }

  async archivedSessions(): Promise<ArchivedSession[]> {
    return (await this.request<{ sessions: ArchivedSession[] }>('GET', '/api/providers/sessions/archived')).sessions;
  }

  /** History, newest page first: `offset` counts back from the latest message; each page is in time order. */
  messages(sessionId: string, limit: number, offset: number) {
    return this.request<HistoryPage>('GET', `/api/providers/sessions/${encodeURIComponent(sessionId)}/messages?limit=${limit}&offset=${offset}`);
  }

  tokenUsage(sessionId: string) {
    return this.request<TokenUsage>('GET', `/api/providers/sessions/${encodeURIComponent(sessionId)}/token-usage`);
  }

  async models(provider: string): Promise<ModelOption[]> {
    return (await this.request<{ models: { OPTIONS: ModelOption[] } }>('GET', `/api/providers/${encodeURIComponent(provider)}/models`)).models.OPTIONS;
  }

  async capabilities(): Promise<ProviderCapabilities[]> {
    return (await this.request<{ providers: ProviderCapabilities[] }>('GET', '/api/providers/capabilities')).providers;
  }

  authStatus(provider: string) {
    return this.request<AuthStatus>('GET', `/api/providers/${encodeURIComponent(provider)}/auth/status`);
  }

  clearContext(sessionId: string) {
    return this.request<unknown>('POST', `/api/providers/sessions/${encodeURIComponent(sessionId)}/clear-context`, {});
  }

  scheduledMessages(sessionId: string) {
    return this.request<ScheduledMessage[]>('GET', `/api/scheduled-messages?sessionId=${encodeURIComponent(sessionId)}`);
  }

  scheduleMessage(input: { sessionId: string; content: string; scheduledFor: string; options: Record<string, unknown> }) {
    return this.request<ScheduledMessage>('POST', '/api/scheduled-messages', input);
  }

  cancelScheduledMessage(id: string) {
    return this.request<unknown>('DELETE', `/api/scheduled-messages/${encodeURIComponent(id)}`);
  }

  /** Stores one chat attachment in CloudCLI's assets folder; the returned record goes in `chat.send` options. */
  async uploadAttachment(name: string, mimeType: string, bytes: Buffer): Promise<StoredAttachment> {
    const form = new FormData();
    form.append('files', new Blob([new Uint8Array(bytes)], { type: mimeType }), name);
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/api/assets/files`, {
        method: 'POST', headers: { authorization: `Bearer ${this.tokens.get()}` }, body: form, signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      throw new CloudCliError(0, `CloudCLI is unreachable at ${this.baseUrl}: ${(error as Error).message}`);
    }
    const json = await response.json().catch(() => null) as { attachments?: StoredAttachment[]; error?: string } | null;
    const stored = json?.attachments?.[0];
    if (!response.ok || !stored) {
      throw new CloudCliError(response.status, `upload failed: ${json?.error ?? `HTTP ${response.status}`}`);
    }
    return stored;
  }
}
