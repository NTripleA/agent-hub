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
  project: { path: string; displayName: string } | null;
};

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
}
