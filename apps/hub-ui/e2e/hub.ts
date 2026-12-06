import type { APIRequestContext, Page } from '@playwright/test';

/** Controls of services/hub-helper/test/e2e-server.ts (a fake CloudCLI behind the real hub-helper). */
export function hub(request: APIRequestContext) {
  const post = async <T>(path: string, data: object = {}): Promise<T> => {
    const response = await request.post(path, { data, headers: { 'x-hub': '1' } });
    if (!response.ok()) {
      throw new Error(`${path}: ${response.status()} ${await response.text()}`);
    }
    return (await response.json()) as T;
  };
  return {
    reset: () => post('/__test/reset'),
    prompt: (input: object, tool = 'Bash', session = 'claude-1') =>
      post<{ requestId: string; approvalId: string; itemId: string }>('/__test/prompt', { session, tool, input }),
    expire: (approvalId: string) => post<{ status: string }>('/__test/expire', { approvalId }),
    codex: (command: string) => post<{ itemId: string; text: string }>('/__test/codex', { command }),
    install: (add: string[], allowScripts = false) => post<{ itemId: string; text: string }>('/__test/install', { add, allowScripts }),
    review: (title: string, steps: Array<{ ok: boolean; text: string }> = []) => post<{ itemId: string }>('/__test/review', { title, steps }),
    question: (question: string) => post<{ itemId: string }>('/__test/question', { question }),
    busy: (session: string, busy: boolean) => post('/__test/busy', { session, busy }),
    complete: (session: string) => post('/__test/complete', { session }),
    chatEvent: (session: string, event: Record<string, unknown>) => post('/__test/chat/event', { session, event }),
    reply: (session: string, text: string) => post('/__test/chat/reply', { session, text }),
    running: (session: string, running: boolean, background = false) => post('/__test/chat/running', { session, running, background }),
    chatState: async () => (await (await request.get('/__test/chat/state')).json()) as {
      created: Array<{ provider: string; projectPath: string; initialMessage: string; model?: string; effort?: string; permissionMode?: string }>;
      scheduled: Array<{ id: string; sessionId: string; content: string; scheduledFor: string; status: string }>;
      uploads: Array<{ name: string; mimeType: string; size: number }>;
      cleared: string[];
      archived: string[];
      steered: Array<{ sessionId: string; content: string }>;
      deleted: string[];
      subscribed: string[];
      repo: string;
      plain: string;
      loose: string;
    },
    report: (key: string, status: 'done' | 'blocked' | 'needs_review', summary: string) => post('/__test/board/report', { key, status, summary }),
    fail: (key: string, error: string) => post('/__test/board/fail', { key, error }),
    usage: (mode: 'ok' | 'error' | 'timeout' | 'shape') => post('/__test/usage', { mode }),
    orchestratorTool: (tool: string, args: Record<string, unknown> = {}) => post<{ text: string }>('/__test/board/orchestrator', { tool, args }),
    boardState: async () => (await (await request.get('/__test/board/state')).json()) as {
      dispatches: Array<{ key: string; stage_index: number; attempt: number; status: string; agent: string | null; role: string | null }>;
      repo: string;
    },
    state: async () => (await (await request.get('/__test/state')).json()) as {
      frames: Array<Record<string, unknown>>;
      messages: Array<{ sessionId: string; content: string; options: Record<string, unknown> }>;
      actions: Array<{ argv: string[] }>;
      ranges: string[];
      grants: Array<{ tool_name: string; consumed_at: string | null }>;
    },
  };
}

export async function openItem(page: Page, itemId: string) {
  await page.goto(`/inbox/?item=${itemId}`);
}
