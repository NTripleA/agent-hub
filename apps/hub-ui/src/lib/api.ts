/**
 * hub-helper API client. Same origin only (dev proxies /api to hub-helper).
 * Every change carries `X-Hub: 1`, which hub-helper requires so that a page
 * on another site can't approve anything (BUILD-PLAN.md section 1).
 */
import type {
  ApiError, HealthResponse, InboxCategory, InboxDetail, InboxListResponse, Peaks, SettingsResponse,
} from '@contract';

export class ApiFailure extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'ApiFailure';
  }
}

async function request<T>(method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      signal,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: method === 'GET' ? {} : { 'content-type': 'application/json', 'x-hub': '1' },
      ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
    });
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      throw error;
    }
    throw new ApiFailure(0, 'OFFLINE', 'Can’t reach hub-helper. Is it running?');
  }
  const text = await response.text();
  const data = text ? (JSON.parse(text) as unknown) : null;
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
  approve: (id: string, feedback: string) => request<{ ok: true }>('POST', `/api/inbox/${encodeURIComponent(id)}/approve`, feedback ? { feedback } : {}),
  sendBack: (id: string, feedback: string) => request<{ ok: true }>('POST', `/api/inbox/${encodeURIComponent(id)}/send-back`, { feedback }),
  snooze: (id: string, until: Date) => request<{ ok: true }>('POST', `/api/inbox/${encodeURIComponent(id)}/snooze`, { until: until.toISOString() }),
  peaks: (mediaId: string, signal?: AbortSignal) => request<Peaks>('GET', `/api/media/${encodeURIComponent(mediaId)}/peaks`, undefined, signal),
  settings: () => request<SettingsResponse>('GET', '/api/settings'),
  updateSettings: (patch: { approvalTimeoutMinutes?: number; keepAwake?: boolean }) => request<SettingsResponse>('PATCH', '/api/settings', patch),
  testTelegram: () => request<{ sent: boolean; error: string | null }>('POST', '/api/settings/telegram/test'),
  health: () => request<HealthResponse>('GET', '/api/health'),
};

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
