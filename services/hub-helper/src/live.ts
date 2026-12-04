/**
 * Live session events for the thread view (BUILD-PLAN.md section 7, M3).
 *
 * hub-helper keeps one socket to CloudCLI (cloudcli/socket.ts). This class
 * keeps each session's current run in memory, so a browser that opens a chat
 * mid-run gets what it missed, and passes new events on to the browsers
 * watching that session. Nothing here is written to disk.
 */
import { EventEmitter } from 'node:events';

import type { CloudCliEvent, SessionChannel } from './cloudcli/socket.js';
import type { ChatMessage } from './contract.js';

/** Event kinds the thread view draws. Others (gateway acks, sidebar deltas) stay here. */
const LIVE_KINDS = new Set([
  'text', 'tool_use', 'tool_result', 'thinking', 'status', 'complete', 'error',
  'permission_request', 'permission_resolved', 'permission_cancelled', 'task_status', 'task_notification',
]);

/** Kinds that only happen while an agent works; after a `complete`, one of these means the next run began. */
const STARTS_RUN = new Set(['text', 'tool_use', 'tool_result', 'thinking', 'permission_request']);

/** A run's buffer is capped; the browser refetches history when a run ends anyway. */
const MAX_EVENTS_PER_RUN = 1000;
/** Tool output beyond this is cut in the live view and in history (the full text stays in the transcript). */
export const MAX_TOOL_OUTPUT_CHARS = 20_000;

type Run = { events: ChatMessage[]; done: boolean };

export function truncateOutput(text: string | undefined): string | undefined {
  if (text === undefined || text.length <= MAX_TOOL_OUTPUT_CHARS) {
    return text;
  }
  return `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n… ${(text.length - MAX_TOOL_OUTPUT_CHARS).toLocaleString('en-US')} more characters not shown`;
}

const pick = <T>(value: unknown, guard: (value: unknown) => value is T): T | undefined => (guard(value) ? value : undefined);
const isString = (value: unknown): value is string => typeof value === 'string';
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
const isNumber = (value: unknown): value is number => typeof value === 'number';

/** Keeps the fields the UI draws, cuts long tool output. Live events and history rows share this shape. */
export function toChatMessage(event: Record<string, unknown>, fallbackId: string): ChatMessage {
  const toolResult = event.toolResult as { content?: unknown; isError?: unknown } | undefined;
  const budget = (event.tokenBudget ?? null) as { used?: unknown; total?: unknown } | null;
  const message: ChatMessage = {
    id: pick(event.id, isString) ?? fallbackId,
    sessionId: pick(event.sessionId, isString) ?? '',
    timestamp: pick(event.timestamp, isString) ?? new Date().toISOString(),
    kind: pick(event.kind, isString) ?? 'unknown',
  };
  const role = event.role === 'user' || event.role === 'assistant' ? event.role : undefined;
  const assign = <K extends keyof ChatMessage>(key: K, value: ChatMessage[K] | undefined) => {
    if (value !== undefined) {
      message[key] = value;
    }
  };
  assign('role', role);
  assign('content', pick(event.content, isString));
  assign('model', pick(event.model, isString));
  assign('toolName', pick(event.toolName, isString));
  assign('toolId', pick(event.toolId, isString));
  if (event.toolInput !== undefined) {
    message.toolInput = event.toolInput;
  }
  if (toolResult && typeof toolResult === 'object') {
    message.toolResult = {
      ...(isString(toolResult.content) ? { content: truncateOutput(toolResult.content) } : {}),
      ...(isBoolean(toolResult.isError) ? { isError: toolResult.isError } : {}),
    };
  }
  if (event.kind === 'tool_result' && isString(event.content)) {
    message.content = truncateOutput(event.content);
  }
  assign('contextCleared', pick(event.contextCleared, isBoolean));
  assign('isCompactSummary', pick(event.isCompactSummary, isBoolean));
  if (Array.isArray(event.files)) {
    message.files = (event.files as Array<Record<string, unknown>>).map((file) => ({
      ...(isString(file?.name) ? { name: file.name } : {}), ...(isString(file?.path) ? { path: file.path } : {}),
    }));
  }
  assign('seq', pick(event.seq, isNumber));
  if (budget && typeof budget === 'object') {
    message.tokenBudget = {
      ...(isNumber(budget.used) ? { used: budget.used } : {}), ...(isNumber(budget.total) ? { total: budget.total } : {}),
    };
  }
  assign('text', pick(event.text, isString));
  assign('status', pick(event.status, isString));
  assign('aborted', pick(event.aborted, isBoolean));
  assign('success', pick(event.success, isBoolean));
  if (event.error !== undefined) {
    message.error = isString(event.error) ? event.error : (event.error as { message?: unknown })?.message ?? 'error';
  }
  return message;
}

export class LiveSessions extends EventEmitter {
  private readonly runs = new Map<string, Run>();
  private counter = 0;

  constructor(channel: SessionChannel) {
    super();
    channel.on('event', (event: CloudCliEvent) => this.onEvent(event));
  }

  onEvent(event: CloudCliEvent): void {
    if (event.kind === 'session_upserted') {
      this.emit('sessions');
      return;
    }
    const sessionId = event.sessionId;
    if (!sessionId || !LIVE_KINDS.has(event.kind)) {
      return;
    }
    let run = this.runs.get(sessionId);
    // A new run starts when CloudCLI restarts seq at 1, or with real work after a `complete`. Bookkeeping that trails
    // a run (token usage `status`, a late `error`, task updates) belongs to the run that just ended.
    const startsWork = STARTS_RUN.has(event.kind);
    if (!run || (event.seq === 1 && run.events.length > 0) || (run.done && startsWork)) {
      run = { events: [], done: false };
      this.runs.set(sessionId, run);
    }
    this.counter += 1;
    const message = toChatMessage(event, `live-${sessionId}-${event.seq ?? 'x'}-${this.counter}`);
    run.events.push(message);
    if (run.events.length > MAX_EVENTS_PER_RUN) {
      run.events.splice(0, run.events.length - MAX_EVENTS_PER_RUN);
    }
    if (event.kind === 'complete') {
      run.done = true;
    }
    this.emit('event', sessionId, message);
  }

  /** The current (or last) run's events, oldest first. */
  replay(sessionId: string): ChatMessage[] {
    return [...(this.runs.get(sessionId)?.events ?? [])];
  }

  /** The latest run ended within `withinMs` (CloudCLI's /running can still list it for a moment). */
  justCompleted(sessionId: string, withinMs = 5000): boolean {
    const run = this.runs.get(sessionId);
    const last = run?.events.at(-1);
    return Boolean(run?.done && last && Date.now() - Date.parse(last.timestamp) < withinMs);
  }

  isRunning(sessionId: string): boolean {
    const run = this.runs.get(sessionId);
    return Boolean(run && !run.done);
  }

  /** The last assistant text of the latest run: a handoff summary is the turn's final text block (section 5). */
  lastAssistantText(sessionId: string): string | null {
    const events = this.runs.get(sessionId)?.events ?? [];
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]!;
      if (event.kind === 'text' && event.role !== 'user' && event.content?.trim()) {
        return event.content;
      }
    }
    return null;
  }

  onSessionEvent(listener: (sessionId: string, event: ChatMessage) => void): () => void {
    this.on('event', listener);
    return () => this.off('event', listener);
  }
}
