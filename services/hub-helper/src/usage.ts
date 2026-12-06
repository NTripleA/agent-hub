/**
 * Usage (BUILD-PLAN.md section 7, M5).
 *
 * - Claude plan: the Agent SDK's experimental usage call, made from
 *   hub-helper with no turn sent (API-SPIKE section 9). The name says it may
 *   change: any failure shows as "unavailable" with the reason.
 * - ChatGPT plan: `rate_limits` from the newest Codex session file, shown as
 *   of Codex's last run; "stale" after 6 hours.
 * - Where it went: tokens per board from the transcripts of sessions run
 *   through Agent Hub, as shares. Estimates: plans don't count tokens the same
 *   way, and sessions outside the hub aren't included.
 * - API spend: not connected (it needs provider admin keys).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { z } from 'zod';

import type { Agent, PlanUsage, PlanWindow, UsageResponse, UsageRow } from './contract.js';
import { iso, newId, type Clock, type Db } from './db.js';
import type { Logger } from './log.js';

const CLAUDE_CACHE_MS = 5 * 60_000;
/** Longer than the SDK reader's own 30 s, so its clearer message usually wins; this one catches a reader that never settles. */
const CLAUDE_TIMEOUT_MS = 35_000;
const STALE_MS = 6 * 3_600_000;

type ClaudeUsage = {
  subscription_type: string | null;
  rate_limits_available: boolean;
  rate_limits: { five_hour?: { utilization: number | null; resets_at: string | null } | null; seven_day?: { utilization: number | null; resets_at: string | null } | null } | null;
};

/**
 * What the experimental call is expected to answer. It's checked rather than trusted: the call may change without notice, and a
 * reading in another shape shows as "unavailable" instead of as a broken bar. Extra fields are fine.
 */
const window = z.looseObject({ utilization: z.number().finite().min(0).max(1000).nullable(), resets_at: z.string().nullable() }).nullable().optional();
const claudeUsageShape = z.looseObject({
  subscription_type: z.string().nullable().optional().transform((value) => value ?? null),
  rate_limits_available: z.boolean(),
  rate_limits: z.looseObject({ five_hour: window, seven_day: window }).nullable().optional().transform((value) => value ?? null),
});

/** Reads Claude plan usage. Injectable so tests never start the SDK. Its answer is `unknown` until checked. */
export type ClaudeUsageReader = () => Promise<unknown>;

/** The real reader: the SDK CloudCLI already installed in this repo, with a query that never sends a turn. */
export const sdkClaudeUsage: ClaudeUsageReader = async (): Promise<ClaudeUsage> => {
  const sdk = await import('@anthropic-ai/claude-agent-sdk') as unknown as { query: (input: unknown) => {
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (options: { skipBehaviors: boolean }) => Promise<ClaudeUsage>;
    close: () => void;
  } };
  // A prompt stream that never yields: the CLI starts, answers control requests, and never gets a turn.
  const never: AsyncIterable<never> = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<never>>(() => undefined) }) };
  // USER and HOME let the CLI find the Keychain login when hub-helper runs as a launchd service.
  const q = sdk.query({ prompt: never, options: { cwd: os.tmpdir(), env: { ...process.env, USER: os.userInfo().username, HOME: os.homedir() } } });
  try {
    if (typeof q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== 'function') {
      throw new Error('the installed Claude Agent SDK has no usage call');
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('the Claude CLI didn\'t answer within 30 s')), 30_000);
    });
    try {
      return await Promise.race([q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), timeout]);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    q.close();
  }
};

/** The newest Codex session file under ~/.codex/sessions/YYYY/MM/DD. */
export function newestCodexSession(root = path.join(os.homedir(), '.codex', 'sessions')): string | null {
  const newest = (dir: string): string[] => {
    try {
      return fs.readdirSync(dir).sort().reverse();
    } catch {
      return [];
    }
  };
  for (const year of newest(root).filter((name) => /^\d{4}$/.test(name))) {
    for (const month of newest(path.join(root, year))) {
      for (const day of newest(path.join(root, year, month))) {
        const dir = path.join(root, year, month, day);
        const files = newest(dir).filter((name) => name.endsWith('.jsonl'))
          .map((name) => ({ file: path.join(dir, name), mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
          .sort((a, b) => b.mtime - a.mtime);
        if (files[0]) {
          return files[0].file;
        }
      }
    }
  }
  return null;
}

const windowLabel = (minutes: number | null | undefined) =>
  minutes === 300 ? '5-hour window' : minutes === 10080 ? 'This week' : minutes ? `${Math.round(minutes / 60)}-hour window` : 'Window';

/** `rate_limits` from the last token_count event of a Codex session file. */
export function codexPlanFrom(file: string | null, now: number): PlanUsage {
  const base = { source: 'codex_plan' as const, label: 'ChatGPT plan (Codex)' };
  if (!file) {
    return { ...base, status: 'unavailable', plan: null, asOf: null, windows: [], reason: 'No Codex sessions on this Mac yet.' };
  }
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.includes('"rate_limits"')) {
      continue;
    }
    try {
      const event = JSON.parse(line) as { timestamp?: string; payload?: { rate_limits?: {
        primary?: { used_percent?: number; window_minutes?: number; resets_at?: number } | null;
        secondary?: { used_percent?: number; window_minutes?: number; resets_at?: number } | null;
        plan_type?: string | null;
      } } };
      const limits = event.payload?.rate_limits;
      if (!limits) {
        continue;
      }
      const windows: PlanWindow[] = [limits.primary, limits.secondary].filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
        .sort((a, b) => (a.window_minutes ?? 0) - (b.window_minutes ?? 0))
        .map((entry) => ({ label: windowLabel(entry.window_minutes), percent: entry.used_percent ?? null, resetsAt: entry.resets_at ? new Date(entry.resets_at * 1000).toISOString() : null }));
      const asOf = event.timestamp ?? new Date(fs.statSync(file).mtimeMs).toISOString();
      const stale = now - Date.parse(asOf) > STALE_MS;
      return {
        ...base, status: stale ? 'stale' : 'ok', plan: limits.plan_type ?? null, asOf, windows,
        reason: stale ? 'As of Codex\'s last run; Codex only reports limits while it works.' : null,
      };
    } catch {
      continue;
    }
  }
  return { ...base, status: 'unavailable', plan: null, asOf: null, windows: [], reason: 'The newest Codex session has no limits in it yet.' };
}

// ── Where it went ────────────────────────────────────────────────────────────

/** Tokens per local day of one session, from its transcript. Cached by file and modification time. */
type DayTokens = Map<string, number>;

const dayOf = (timestamp: string) => {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

/**
 * Claude: each assistant message's usage, once per message id (a message is written once per content block).
 * Counted: input + cache writes + output; cache reads are left out (they cost the plan little).
 */
export function claudeTokensByDay(file: string): DayTokens {
  const days: DayTokens = new Map();
  const seen = new Set<string>();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('"usage"')) {
      continue;
    }
    try {
      const row = JSON.parse(line) as { type?: string; timestamp?: string; message?: { id?: string; usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number } } };
      const usage = row.message?.usage;
      if (row.type !== 'assistant' || !usage || !row.timestamp) {
        continue;
      }
      const id = row.message?.id;
      if (id) {
        if (seen.has(id)) {
          continue;
        }
        seen.add(id);
      }
      const tokens = (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0);
      days.set(dayOf(row.timestamp), (days.get(dayOf(row.timestamp)) ?? 0) + tokens);
    } catch {
      continue;
    }
  }
  return days;
}

/** Codex: the growth of `total_token_usage` between token_count events (uncached input + output). */
export function codexTokensByDay(file: string): DayTokens {
  const days: DayTokens = new Map();
  let previous = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('"token_count"')) {
      continue;
    }
    try {
      const row = JSON.parse(line) as { timestamp?: string; payload?: { info?: { total_token_usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number } } | null } };
      const total = row.payload?.info?.total_token_usage;
      if (!total || !row.timestamp) {
        continue;
      }
      const value = (total.input_tokens ?? 0) - (total.cached_input_tokens ?? 0) + (total.output_tokens ?? 0);
      if (value > previous) {
        days.set(dayOf(row.timestamp), (days.get(dayOf(row.timestamp)) ?? 0) + value - previous);
      }
      previous = Math.max(previous, value);
    } catch {
      continue;
    }
  }
  return days;
}

export type TranscriptFinder = { claude: (sessionId: string) => string | null; codex: (sessionId: string) => string | null };

/** Where Claude Code and Codex keep each session's transcript. */
export function localTranscripts(home = os.homedir()): TranscriptFinder {
  const claudeRoot = path.join(home, '.claude', 'projects');
  const codexRoot = path.join(home, '.codex', 'sessions');
  let codexIndex: Map<string, string> | null = null;
  let codexIndexAt = 0;
  return {
    claude: (sessionId) => {
      try {
        for (const project of fs.readdirSync(claudeRoot)) {
          const file = path.join(claudeRoot, project, `${sessionId}.jsonl`);
          if (fs.existsSync(file)) {
            return file;
          }
        }
      } catch {
        return null;
      }
      return null;
    },
    codex: (sessionId) => {
      if (!codexIndex || Date.now() - codexIndexAt > 60_000) {
        codexIndex = new Map();
        codexIndexAt = Date.now();
        const walk = (dir: string, depth: number) => {
          let entries: fs.Dirent[];
          try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const entry of entries) {
            if (entry.isDirectory() && depth < 3) {
              walk(path.join(dir, entry.name), depth + 1);
            } else if (entry.name.endsWith('.jsonl')) {
              const id = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(entry.name)?.[1];
              if (id) {
                codexIndex!.set(id, path.join(dir, entry.name));
              }
            }
          }
        };
        walk(codexRoot, 0);
      }
      return codexIndex.get(sessionId) ?? null;
    },
  };
}

/**
 * CloudCLI gives sessions its own ids; the CLIs name their transcripts by theirs. CloudCLI's database maps them
 * (sessions.provider_session_id, and jsonl_path for Claude). Read-only, opened per lookup, cached.
 */
export function cloudcliTranscripts(dbPath: string, local: TranscriptFinder = localTranscripts()): TranscriptFinder {
  const cache = new Map<string, { providerId: string | null; jsonl: string | null }>();
  const lookup = (sessionId: string) => {
    const known = cache.get(sessionId);
    if (known?.providerId) {
      return known;
    }
    let row: { provider_session_id: string | null; jsonl_path: string | null } | undefined;
    try {
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        row = db.prepare('SELECT provider_session_id, jsonl_path FROM sessions WHERE session_id = ?').get(sessionId) as typeof row;
      } finally {
        db.close();
      }
    } catch {
      row = undefined;
    }
    const value = { providerId: row?.provider_session_id ?? null, jsonl: row?.jsonl_path ?? null };
    cache.set(sessionId, value);
    return value;
  };
  return {
    claude: (sessionId) => {
      const { providerId, jsonl } = lookup(sessionId);
      if (jsonl && fs.existsSync(jsonl)) {
        return jsonl;
      }
      return local.claude(providerId ?? sessionId);
    },
    codex: (sessionId) => {
      const { providerId, jsonl } = lookup(sessionId);
      if (jsonl && fs.existsSync(jsonl)) {
        return jsonl;
      }
      return local.codex(providerId ?? sessionId);
    },
  };
}

export type UsageDeps = {
  db: Db; log: Logger; claudeUsage?: ClaudeUsageReader; codexFile?: () => string | null; transcripts?: TranscriptFinder; clock?: Clock;
  /** How long a Claude reading may take before it counts as unavailable (default 35 s). */
  claudeTimeoutMs?: number;
};

export class UsageService {
  private readonly clock: Clock;
  private claudeCache: { at: number; value: PlanUsage } | null = null;
  /** A reading in progress, shared by everyone who asks meanwhile (the Usage page, a refresh), so a slow CLI starts once. */
  private claudeReading: Promise<PlanUsage> | null = null;
  private readonly dayCache = new Map<string, { mtime: number; days: DayTokens }>();

  constructor(private readonly deps: UsageDeps) {
    this.clock = deps.clock ?? Date.now;
  }

  async claudePlan(force = false): Promise<PlanUsage> {
    if (!force && this.claudeCache && this.clock() - this.claudeCache.at < CLAUDE_CACHE_MS) {
      return this.claudeCache.value;
    }
    this.claudeReading ??= this.readClaudePlan().finally(() => {
      this.claudeReading = null;
    });
    return this.claudeReading;
  }

  /**
   * One reading. Never throws: an error, no answer in time, or an answer in an unexpected shape all come back as "unavailable" with
   * the reason, so Usage shows that and nothing else depends on it (the Board spots plan limits from the worker's own error).
   */
  private async readClaudePlan(): Promise<PlanUsage> {
    const base = { source: 'claude_plan' as const, label: 'Claude plan' };
    const unavailable = (reason: string, plan: string | null = null): PlanUsage => ({ ...base, status: 'unavailable', plan, asOf: null, windows: [], reason });
    const limitMs = this.deps.claudeTimeoutMs ?? CLAUDE_TIMEOUT_MS;
    let value: PlanUsage;
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`the Claude CLI didn't answer within ${limitMs >= 1000 ? `${Math.round(limitMs / 1000)} s` : `${limitMs} ms`}`)), limitMs);
      });
      const answer = await Promise.race([(this.deps.claudeUsage ?? sdkClaudeUsage)(), timeout]);
      const parsed = claudeUsageShape.safeParse(answer);
      if (!parsed.success) {
        this.deps.log.warn('Claude plan usage came back in an unexpected shape',
          { issues: parsed.error.issues.slice(0, 3).map((issue) => `${issue.path.join('.')}: ${issue.message}`) });
        value = unavailable('Claude answered in a shape Agent Hub doesn\'t recognise. The usage call is experimental, so a Claude update may have changed it.');
      } else if (!parsed.data.rate_limits_available || !parsed.data.rate_limits) {
        value = unavailable('This login has no plan limits to show (an API key, or a login without the usage scope).', parsed.data.subscription_type);
      } else {
        const usage = parsed.data;
        const toWindows = (label: string, entry: { utilization: number | null; resets_at: string | null } | null | undefined): PlanWindow[] =>
          entry ? [{ label, percent: entry.utilization, resetsAt: entry.resets_at }] : [];
        value = {
          ...base, status: 'ok', plan: usage.subscription_type, asOf: iso(this.clock()),
          windows: [...toWindows('Current session', usage.rate_limits!.five_hour), ...toWindows('This week', usage.rate_limits!.seven_day)], reason: null,
        };
      }
    } catch (error) {
      value = unavailable(error instanceof Error && error.message ? error.message : 'the Claude CLI failed without saying why');
    } finally {
      clearTimeout(timer);
    }
    this.claudeCache = { at: this.clock(), value };
    this.snapshot('claude_plan', value);
    return value;
  }

  codexPlan(): PlanUsage {
    const value = codexPlanFrom((this.deps.codexFile ?? newestCodexSession)(), this.clock());
    this.snapshot('codex_plan', value);
    return value;
  }

  private snapshot(source: 'claude_plan' | 'codex_plan', value: PlanUsage): void {
    // One row per reading, for later trends; trimmed to the last 30 days.
    this.deps.db.prepare('INSERT INTO usage_snapshots (id, source, ok, payload_json, error, captured_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(newId(this.clock()), source, value.status === 'unavailable' ? 0 : 1, JSON.stringify(value), value.reason, iso(this.clock()));
    this.deps.db.prepare('DELETE FROM usage_snapshots WHERE captured_at < ?').run(iso(this.clock() - 30 * 86_400_000));
  }

  private days(file: string, agent: Agent): DayTokens {
    const mtime = fs.statSync(file).mtimeMs;
    const cached = this.dayCache.get(file);
    if (cached && cached.mtime === mtime) {
      return cached.days;
    }
    const days = agent === 'claude' ? claudeTokensByDay(file) : codexTokensByDay(file);
    this.dayCache.set(file, { mtime, days });
    return days;
  }

  /** Token shares per board (and Dot, and chats) over the last 7 or 30 days. */
  whereItWent(period: 'week' | 'month'): { rows: UsageRow[]; totals: { claudeTokens: number; codexTokens: number } } {
    const transcripts = this.deps.transcripts ?? localTranscripts();
    const from = new Date(this.clock() - (period === 'week' ? 7 : 30) * 86_400_000);
    const fromDay = dayOf(from.toISOString());
    const sessions = this.deps.db.prepare(`SELECT s.cloudcli_session_id AS id, s.agent, t.kind, t.card_id, b1.id AS board_id,
        b1.name || CASE WHEN b1.archived_at IS NULL THEN '' ELSE ' (archived)' END AS board_name,
        b2.id AS orch_board_id, b2.name || CASE WHEN b2.archived_at IS NULL THEN '' ELSE ' (archived)' END AS orch_board_name
      FROM thread_sessions s JOIN threads t ON t.id = s.thread_id
      LEFT JOIN cards c ON c.id = t.card_id LEFT JOIN boards b1 ON b1.id = c.board_id
      LEFT JOIN boards b2 ON b2.orchestrator_thread_id = t.id`).all() as Array<{
      id: string; agent: Agent; kind: string; card_id: string | null; board_id: string | null; board_name: string | null; orch_board_id: string | null; orch_board_name: string | null;
    }>;
    const rows = new Map<string, UsageRow>();
    const totals = { claudeTokens: 0, codexTokens: 0 };
    for (const session of sessions) {
      const file = session.agent === 'claude' ? transcripts.claude(session.id) : transcripts.codex(session.id);
      if (!file) {
        continue;
      }
      let tokens = 0;
      for (const [day, count] of this.days(file, session.agent)) {
        if (day >= fromDay) {
          tokens += count;
        }
      }
      if (tokens === 0) {
        continue;
      }
      const boardId = session.board_id ?? session.orch_board_id;
      const key = boardId ? `board:${boardId}` : session.kind === 'dot' ? 'dot' : 'chats';
      const name = session.board_name ?? session.orch_board_name ?? '';
      const label = boardId ? (name.endsWith(' (archived)') ? `${name.slice(0, -11)} board (archived)` : `${name} board`) : session.kind === 'dot' ? 'Dot' : 'Chats';
      const row = rows.get(key) ?? { key, label, claudeTokens: 0, codexTokens: 0, claudeShare: null, codexShare: null };
      if (session.agent === 'claude') {
        row.claudeTokens += tokens;
        totals.claudeTokens += tokens;
      } else {
        row.codexTokens += tokens;
        totals.codexTokens += tokens;
      }
      rows.set(key, row);
    }
    const list = [...rows.values()].map((row) => ({
      ...row,
      claudeShare: totals.claudeTokens ? row.claudeTokens / totals.claudeTokens : null,
      codexShare: totals.codexTokens ? row.codexTokens / totals.codexTokens : null,
    })).sort((a, b) => (b.claudeTokens + b.codexTokens) - (a.claudeTokens + a.codexTokens));
    return { rows: list, totals };
  }

  async usage(period: 'week' | 'month', force = false): Promise<UsageResponse> {
    const [claude, codex] = [await this.claudePlan(force), this.codexPlan()];
    const where = this.whereItWent(period);
    return {
      plans: [claude, codex], period, rows: where.rows, totals: where.totals,
      apiSpend: { status: 'not_connected', reason: 'API spend needs your providers\' admin keys, which Agent Hub doesn\'t use yet.' },
      updatedAt: iso(this.clock()),
    };
  }
}
