/**
 * Dot (BUILD-PLAN.md section 7, M5): a long-lived Claude chat in its own
 * folder (default `~/.agent-hub/dot`, outside every repo), with its memory as
 * plain files there. It watches your boards and inbox, keeps reminders
 * (honoring quiet hours), and can send a morning summary.
 *
 * Reminders fire as Telegram pings and show on the Dot screen; they don't
 * start a Dot turn. The morning check does start one, once a day, and only
 * after you've started talking to Dot.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ConflictError, NotFoundError } from './approvals/service.js';
import { ORCHESTRATOR_CONTEXT_END, ORCHESTRATOR_CONTEXT_START, type BoardService } from './boards.js';
import type { ChatService } from './chats.js';
import type { AttachmentRecord, DotSettings, DotView, ReminderView, Repeat } from './contract.js';
import { getSetting, iso, newId, setSetting, type Clock, type Db } from './db.js';
import type { HubEvents } from './events.js';
import type { Logger } from './log.js';
import type { Notifier } from './telegram.js';
import type { ThreadService } from './threads.js';

const KEY = {
  folder: 'dot.folder', model: 'dot.model', effort: 'dot.effort', quietStart: 'dot.quiet_start', quietEnd: 'dot.quiet_end',
  morningEnabled: 'dot.morning_enabled', morningAt: 'dot.morning_at', watched: 'dot.watched_boards', threadId: 'dot.thread_id',
  lastMorning: 'dot.last_morning_check',
} as const;

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const TICK_MS = 30_000;

/** Dot reads and writes its own memory files; everything else asks. */
const DOT_TOOLS = ['Read', 'Glob', 'Grep', 'LS', 'Write', 'Edit', 'MultiEdit'];

const MEMORY_TEMPLATE = `# Dot's memory

Dot keeps notes here between conversations: what you like, decisions you made, recurring things to watch.
You can edit this file yourself.
`;

export function dotPreamble(folder: string): string {
  return [
    'You are Dot, the user\'s assistant in Agent Hub. You keep an eye on their boards and inbox, keep reminders, and help them decide what to do next.',
    `Your folder is ${folder}. Your memory is MEMORY.md there: read it when a conversation starts, and update it when you learn something worth keeping.`,
    'Tools (agent-hub): board_status, list_inbox, schedule_reminder, list_reminders, cancel_reminder, and the board tools (list_cards, get_card, '
      + 'create_card, update_card, move_card, remember_decision) with the board\'s name or card prefix in `board`.',
    'Don\'t do project work yourself: put it on a board as a card. Never push, upload or run commands outside your folder.',
    'Reminders reach the user as a Telegram ping (outside quiet hours) and on the Dot screen. The context block at the start of each message is from the hub.',
  ].join('\n');
}

const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

export type DotDeps = {
  db: Db;
  threads: ThreadService;
  chats: ChatService;
  boards: BoardService;
  notifier: Notifier;
  events: HubEvents;
  log: Logger;
  dataDir: string;
  clock?: Clock;
};

export class DotService {
  private readonly clock: Clock;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(private readonly deps: DotDeps) {
    this.clock = deps.clock ?? Date.now;
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  // ── Settings ─────────────────────────────────────────────────────────────

  settings(): DotSettings {
    const { db } = this.deps;
    return {
      folder: getSetting(db, KEY.folder, path.join(this.deps.dataDir, 'dot')),
      model: getSetting<string | null>(db, KEY.model, null),
      effort: getSetting<string | null>(db, KEY.effort, null),
      quietStart: getSetting<string | null>(db, KEY.quietStart, '22:00'),
      quietEnd: getSetting<string | null>(db, KEY.quietEnd, '07:00'),
      morningEnabled: getSetting(db, KEY.morningEnabled, true),
      morningAt: getSetting(db, KEY.morningAt, '07:00'),
      watchedBoards: getSetting<string[]>(db, KEY.watched, []),
    };
  }

  updateSettings(patch: Partial<DotSettings>): DotSettings {
    const { db } = this.deps;
    for (const field of ['quietStart', 'quietEnd', 'morningAt'] as const) {
      const value = patch[field];
      if (value !== undefined && value !== null && !HHMM.test(value)) {
        throw new ConflictError(`${field}: use 24-hour HH:MM, like 22:00`);
      }
    }
    if ((patch.quietStart === null) !== (patch.quietEnd === null) && patch.quietStart !== undefined && patch.quietEnd !== undefined) {
      throw new ConflictError('set both ends of the quiet hours, or neither');
    }
    if (patch.folder !== undefined) {
      const folder = patch.folder.trim().replace(/^~(?=$|\/)/, os.homedir());
      if (!path.isAbsolute(folder)) {
        throw new ConflictError('Dot\'s folder needs a full path, like ~/.agent-hub/dot');
      }
      if (this.threadId() && folder !== this.settings().folder) {
        throw new ConflictError('Dot is already running in its current folder. Move its files yourself, then change this.');
      }
      setSetting(db, KEY.folder, folder);
    }
    if (patch.watchedBoards !== undefined) {
      const known = new Set(this.deps.boards.list().map((board) => board.id));
      const unknown = patch.watchedBoards.filter((id) => !known.has(id));
      if (unknown.length > 0) {
        throw new ConflictError(`no board ${unknown[0]}`);
      }
      setSetting(db, KEY.watched, patch.watchedBoards);
    }
    const plain: Array<[keyof DotSettings, string]> = [['model', KEY.model], ['effort', KEY.effort], ['quietStart', KEY.quietStart],
      ['quietEnd', KEY.quietEnd], ['morningEnabled', KEY.morningEnabled], ['morningAt', KEY.morningAt]];
    for (const [field, key] of plain) {
      if (patch[field] !== undefined) {
        setSetting(db, key, patch[field]);
      }
    }
    const settings = this.settings();
    const row = this.activeRow();
    if (row && (patch.model !== undefined || patch.effort !== undefined)) {
      this.deps.threads.setSelection(row.id, { model: settings.model, effort: settings.effort, permissionMode: 'default' });
    }
    this.deps.events.publish({ type: 'dot.changed' });
    return settings;
  }

  // ── The chat ─────────────────────────────────────────────────────────────

  private threadId(): string | null {
    const id = getSetting<string | null>(this.deps.db, KEY.threadId, null);
    return id && this.deps.threads.thread(id) ? id : null;
  }

  private activeRow() {
    const id = this.threadId();
    const thread = id ? this.deps.threads.thread(id) : null;
    return thread?.active_session_id ? this.deps.threads.sessionById(thread.active_session_id) : null;
  }

  sessionId(): string | null {
    return this.activeRow()?.cloudcli_session_id ?? null;
  }

  isDotThread(threadId: string): boolean {
    return threadId === this.threadId();
  }

  /** Creates Dot's folder and its memory file, once. */
  ensureFolder(): string {
    const { folder } = this.settings();
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const memory = path.join(folder, 'MEMORY.md');
    if (!fs.existsSync(memory)) {
      fs.writeFileSync(memory, MEMORY_TEMPLATE, { mode: 0o600 });
    }
    return folder;
  }

  /** What Dot reads with every message: the time, quiet hours, boards, inbox and reminders. Hidden in history. */
  prefixFor(threadId: string): string | null {
    return this.isDotThread(threadId) ? this.context() : null;
  }

  context(): string {
    const settings = this.settings();
    const now = new Date(this.clock());
    const boards = this.watched();
    const lines = boards.map((board) => {
      const cards = this.deps.boards.cards(board.id);
      const count = (column: string) => cards.filter((card) => card.column === column).length;
      const needs = cards.filter((card) => card.column === 'needs_you').map((card) => `${card.key} ${card.title}`).slice(0, 5);
      return `- ${board.name} (${board.cardPrefix}): ${count('ready')} ready, ${count('picked_up')} working, ${count('needs_you')} need the user, `
        + `${count('done')} done${needs.length ? `. Waiting on the user: ${needs.join('; ')}` : ''}`;
    });
    const inbox = this.deps.db.prepare("SELECT title FROM inbox_items WHERE status = 'open' ORDER BY created_at DESC LIMIT 8").all() as Array<{ title: string }>;
    const reminders = this.reminders().slice(0, 6);
    return [
      ORCHESTRATOR_CONTEXT_START,
      `It is ${now.toLocaleString('en-US', { weekday: 'long', hour: 'numeric', minute: '2-digit', month: 'short', day: 'numeric' })} `
        + `(${Intl.DateTimeFormat().resolvedOptions().timeZone}).`,
      settings.quietStart && settings.quietEnd ? `Quiet hours: ${settings.quietStart}–${settings.quietEnd} (no pings then).` : 'No quiet hours.',
      boards.length > 0 ? `Boards you watch:\n${lines.join('\n')}` : 'No boards yet.',
      inbox.length > 0 ? `Open in the user's inbox: ${inbox.map((item) => item.title).join('; ')}` : 'The inbox is empty.',
      reminders.length > 0 ? `Reminders: ${reminders.map((reminder) => `${reminder.text} (${new Date(reminder.dueAt).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`
        + `${reminder.repeat ? `, ${reminder.repeat}` : ''}${reminder.deferredByQuietHours ? ', came due in quiet hours, so it pings when they end' : ''})`).join('; ')}` : 'No reminders.',
      ORCHESTRATOR_CONTEXT_END,
    ].join('\n');
  }

  async send(input: { content: string; attachments: AttachmentRecord[]; force: boolean }): Promise<{ sessionId: string }> {
    const existing = this.sessionId();
    if (existing) {
      await this.deps.chats.send(existing, input);
      return { sessionId: existing };
    }
    const folder = this.ensureFolder();
    const settings = this.settings();
    const started = await this.deps.threads.start({
      folder, agent: 'claude', kind: 'dot', title: 'Dot', role: null,
      ...(settings.model ? { model: settings.model } : {}), ...(settings.effort ? { effort: settings.effort } : {}),
      permissionMode: 'default', allowedTools: DOT_TOOLS,
      message: `{{HUB_PREAMBLE}}\n${dotPreamble(folder)}\n\n${this.context()}\n\n${input.content}`, rawMessage: true,
    }, input.attachments.length ? { attachments: input.attachments } : {});
    setSetting(this.deps.db, KEY.threadId, started.threadId);
    this.deps.events.publish({ type: 'dot.changed' });
    return { sessionId: started.cloudcliSessionId };
  }

  // ── Boards Dot watches ───────────────────────────────────────────────────

  watched() {
    const ids = this.settings().watchedBoards;
    const boards = this.deps.boards.list();
    return ids.length > 0 ? boards.filter((board) => ids.includes(board.id)) : boards;
  }

  /** A board by name or card prefix, for Dot's board tools. */
  boardByName(name: string): string {
    const needle = name.trim().toLowerCase();
    const found = this.deps.boards.list().find((board) => board.name.toLowerCase() === needle || board.cardPrefix.toLowerCase() === needle);
    if (!found) {
      throw new NotFoundError(`no board called ${name}; boards: ${this.deps.boards.list().map((board) => `${board.name} (${board.cardPrefix})`).join(', ') || 'none'}`);
    }
    return found.id;
  }

  boardStatus(name: string | null): string {
    const boards = name ? this.deps.boards.list().filter((board) => board.id === this.boardByName(name)) : this.watched();
    if (boards.length === 0) {
      return 'No boards yet.';
    }
    return boards.map((board) => {
      const cards = this.deps.boards.cards(board.id);
      const section = (column: string, label: string) => {
        const list = cards.filter((card) => card.column === column);
        return list.length ? `${label}: ${list.map((card) => `${card.key} ${card.title}${card.needsYouDetail && column === 'needs_you' ? ` (${card.needsYouDetail})` : ''}`).join('; ')}` : '';
      };
      return [`${board.name} (${board.cardPrefix})`, section('needs_you', 'Needs the user'), section('picked_up', 'Working'), section('ready', 'Ready'),
        section('draft', 'Draft'), `Done: ${cards.filter((card) => card.column === 'done').length}`].filter(Boolean).join('\n');
    }).join('\n\n');
  }

  inboxSummary(): string {
    const items = this.deps.db.prepare(`SELECT title, kind, status, snoozed_until, created_at FROM inbox_items WHERE status IN ('open', 'snoozed')
        ORDER BY created_at DESC LIMIT 30`).all() as Array<{ title: string; kind: string; status: string; snoozed_until: string | null; created_at: string }>;
    if (items.length === 0) {
      return 'The inbox is empty.';
    }
    return items.map((item) => `- ${item.title} (${item.kind}${item.status === 'snoozed' ? `, snoozed until ${item.snoozed_until}` : ''})`).join('\n');
  }

  // ── Reminders ────────────────────────────────────────────────────────────

  reminders(): ReminderView[] {
    const rows = this.deps.db.prepare("SELECT * FROM schedules WHERE status = 'pending' ORDER BY due_at").all() as Array<{
      id: string; text: string; due_at: string; recurrence_json: string | null; quiet_until: string | null; created_by: ReminderView['createdBy'];
    }>;
    return rows.map((row) => ({
      id: row.id, text: row.text, dueAt: row.quiet_until ?? row.due_at,
      repeat: row.recurrence_json ? (JSON.parse(row.recurrence_json) as { repeat: Repeat }).repeat : null,
      createdBy: row.created_by, deferredByQuietHours: Boolean(row.quiet_until),
    }));
  }

  addReminder(input: { text: string; at: string; repeat: Repeat | null }, createdBy: 'user' | 'dot'): ReminderView {
    const due = Date.parse(input.at);
    if (Number.isNaN(due)) {
      throw new ConflictError('the time isn\'t a date I can read; use ISO 8601, like 2026-12-05T12:15:00-05:00');
    }
    if (due < this.clock() - 60_000) {
      throw new ConflictError('that time has passed');
    }
    const id = newId(this.clock());
    this.deps.db.prepare(`INSERT INTO schedules (id, thread_id, text, due_at, recurrence_json, status, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`)
      .run(id, this.threadId(), input.text.trim(), iso(due), input.repeat ? JSON.stringify({ repeat: input.repeat }) : null, createdBy, iso(this.clock()));
    this.deps.events.publish({ type: 'dot.changed' });
    return this.reminders().find((reminder) => reminder.id === id)!;
  }

  cancelReminder(id: string): void {
    const result = this.deps.db.prepare("UPDATE schedules SET status = 'cancelled' WHERE id = ? AND status = 'pending'").run(id);
    if (result.changes === 0) {
      throw new NotFoundError('no such pending reminder');
    }
    this.deps.events.publish({ type: 'dot.changed' });
  }

  /** Is this moment inside quiet hours (local time, wrapping past midnight)? */
  isQuiet(at: number): boolean {
    const { quietStart, quietEnd } = this.settings();
    if (!quietStart || !quietEnd || quietStart === quietEnd) {
      return false;
    }
    const date = new Date(at);
    const minutes = date.getHours() * 60 + date.getMinutes();
    const start = toMinutes(quietStart);
    const end = toMinutes(quietEnd);
    return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
  }

  /** The end of the quiet hours that contain `at`. */
  quietEndAfter(at: number): number {
    const { quietEnd } = this.settings();
    const end = new Date(at);
    end.setHours(Number(quietEnd!.slice(0, 2)), Number(quietEnd!.slice(3, 5)), 0, 0);
    if (end.getTime() <= at) {
      end.setDate(end.getDate() + 1);
    }
    return end.getTime();
  }

  private nextOccurrence(dueAt: number, repeat: Repeat): number {
    const next = new Date(dueAt);
    if (repeat === 'monthly') {
      // Same day next month, at the same local time; a day the month doesn't have becomes its last day.
      const day = next.getDate();
      next.setDate(1);
      next.setMonth(next.getMonth() + 1);
      next.setDate(Math.min(day, new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate()));
      return next.getTime() <= this.clock() ? this.nextOccurrence(next.getTime(), repeat) : next.getTime();
    }
    do {
      next.setDate(next.getDate() + (repeat === 'weekly' ? 7 : 1));
    } while (repeat === 'weekdays' && (next.getDay() === 0 || next.getDay() === 6));
    return next.getTime() <= this.clock() ? this.nextOccurrence(next.getTime(), repeat) : next.getTime();
  }

  // ── The clock ────────────────────────────────────────────────────────────

  /** Every 30 s: due reminders, then the morning check. */
  async tick(): Promise<void> {
    if (this.ticking) {
      return;
    }
    this.ticking = true;
    try {
      await this.fireReminders();
      await this.maybeMorningCheck();
    } catch (error) {
      this.deps.log.error('dot tick failed', { error });
    } finally {
      this.ticking = false;
    }
  }

  async fireReminders(): Promise<void> {
    const now = this.clock();
    const due = this.deps.db.prepare("SELECT * FROM schedules WHERE status = 'pending' AND COALESCE(quiet_until, due_at) <= ? ORDER BY due_at").all(iso(now)) as Array<{
      id: string; text: string; due_at: string; recurrence_json: string | null; quiet_until: string | null;
    }>;
    for (const reminder of due) {
      if (this.isQuiet(now)) {
        // Quiet hours: hold it until they end (honoured for every reminder, Dot's and yours).
        this.deps.db.prepare('UPDATE schedules SET quiet_until = ? WHERE id = ?').run(iso(this.quietEndAfter(now)), reminder.id);
        continue;
      }
      await this.deps.notifier.notify({
        dedupeKey: `reminder:${reminder.id}:${reminder.due_at}`, targetKind: 'reminder', targetId: reminder.id,
        title: reminder.text, need: 'a reminder from Dot', linkPath: '/dot/',
      });
      const repeat = reminder.recurrence_json ? (JSON.parse(reminder.recurrence_json) as { repeat: Repeat }).repeat : null;
      if (repeat) {
        this.deps.db.prepare('UPDATE schedules SET due_at = ?, quiet_until = NULL, fired_at = ? WHERE id = ?')
          .run(iso(this.nextOccurrence(Date.parse(reminder.due_at), repeat)), iso(now), reminder.id);
      } else {
        this.deps.db.prepare("UPDATE schedules SET status = 'fired', fired_at = ? WHERE id = ?").run(iso(now), reminder.id);
      }
      this.deps.events.publish({ type: 'dot.changed' });
    }
  }

  /** Today's morning check time, or tomorrow's if today's has passed. Null when it's off. */
  nextCheckAt(): number | null {
    const { morningEnabled, morningAt } = this.settings();
    if (!morningEnabled) {
      return null;
    }
    const at = new Date(this.clock());
    at.setHours(Number(morningAt.slice(0, 2)), Number(morningAt.slice(3, 5)), 0, 0);
    const today = at.toDateString();
    if (at.getTime() <= this.clock() && getSetting<string | null>(this.deps.db, KEY.lastMorning, null) === today) {
      at.setDate(at.getDate() + 1);
    }
    return at.getTime();
  }

  private async maybeMorningCheck(): Promise<void> {
    const { morningEnabled, morningAt } = this.settings();
    if (!morningEnabled || !this.sessionId()) {
      return;
    }
    const now = new Date(this.clock());
    const today = now.toDateString();
    if (getSetting<string | null>(this.deps.db, KEY.lastMorning, null) === today || now.getHours() * 60 + now.getMinutes() < toMinutes(morningAt)) {
      return;
    }
    // Past today's time and not done yet (also covers a Mac that was asleep at the time): run it once.
    await this.morningCheck();
  }

  /** Sends Dot the overnight activity and asks for a short summary; pings you when it's ready to read. */
  async morningCheck(): Promise<{ sessionId: string }> {
    const now = this.clock();
    const last = getSetting<string | null>(this.deps.db, `${KEY.lastMorning}_at`, null);
    const since = last ? Date.parse(last) : now - 24 * 3_600_000;
    setSetting(this.deps.db, KEY.lastMorning, new Date(now).toDateString());
    setSetting(this.deps.db, `${KEY.lastMorning}_at`, iso(now));
    const digest = this.activitySince(since);
    const message = [
      `[Agent Hub morning check] Summarize what happened since ${new Date(since).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' })} `
        + 'for the user: a few short lines per board, what needs them first, and today\'s reminders. Don\'t start any work.',
      digest || 'Nothing changed on the watched boards or in the inbox.',
    ].join('\n\n');
    const result = await this.send({ content: message, attachments: [], force: true });
    if (this.isQuiet(now)) {
      // Quiet hours: the summary waits on the Dot screen; no ping.
      return result;
    }
    void this.deps.notifier.notify({
      dedupeKey: `dot:morning:${new Date(now).toDateString()}`, targetKind: 'dot', targetId: 'morning', title: 'Morning summary',
      need: 'Dot\'s morning summary is ready', linkPath: '/dot/',
    });
    return result;
  }

  /** Card moves, reports and inbox activity on the watched boards since a time, as plain lines for Dot. */
  activitySince(since: number): string {
    const { db } = this.deps;
    const out: string[] = [];
    for (const board of this.watched()) {
      const events = db.prepare(`SELECT c.key, c.title, e.kind, e.detail_json FROM card_events e JOIN cards c ON c.id = e.card_id
          WHERE c.board_id = ? AND e.at >= ? AND (e.kind IN ('reported', 'created') OR (e.kind = 'moved' AND json_extract(e.detail_json, '$.to') IN ('done', 'needs_you')))
          ORDER BY e.id`).all(board.id, iso(since)) as Array<{ key: string; title: string; kind: string; detail_json: string }>;
      if (events.length === 0) {
        continue;
      }
      out.push(`${board.name}:`, ...events.map((event) => {
        const detail = JSON.parse(event.detail_json) as Record<string, string>;
        if (event.kind === 'moved') {
          return `- ${event.key} ${event.title} → ${detail.to === 'done' ? 'Done' : `Needs you${detail.detail ? ` (${detail.detail})` : ''}`}`;
        }
        if (event.kind === 'created') {
          return `- ${event.key} ${event.title} was created`;
        }
        return `- ${event.key} reported ${detail.status}: ${String(detail.summary ?? '').slice(0, 300)}`;
      }));
    }
    const resolved = (db.prepare(`SELECT COUNT(*) AS n FROM inbox_items WHERE resolved_at >= ?`).get(iso(since)) as { n: number }).n;
    const open = (db.prepare("SELECT COUNT(*) AS n FROM inbox_items WHERE status = 'open'").get() as { n: number }).n;
    out.push(`Inbox: ${open} open, ${resolved} resolved since then.`);
    return out.join('\n');
  }

  // ── The Dot screen ───────────────────────────────────────────────────────

  view(): DotView {
    const { db } = this.deps;
    const settings = this.settings();
    const boards = this.watched();
    const nextCheck = this.sessionId() ? this.nextCheckAt() : null;
    const startOfDay = new Date(this.clock());
    startOfDay.setHours(0, 0, 0, 0);
    const working = boards.flatMap((board) => this.deps.boards.cards(board.id).filter((card) => card.column === 'picked_up').map((card) => ({
      cardId: card.id, key: card.key, title: card.title, boardId: board.id, boardName: board.name, agent: card.current?.agent ?? null, stageStartedAt: card.stageStartedAt,
    })));
    const needsYou = (db.prepare(`SELECT id, title, subtitle, status, snoozed_until, created_at FROM inbox_items WHERE status IN ('open', 'snoozed')
        ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, created_at DESC LIMIT 20`).all() as Array<{
      id: string; title: string; subtitle: string | null; status: 'open' | 'snoozed'; snoozed_until: string | null; created_at: string;
    }>).map((item) => ({ id: item.id, title: item.title, subtitle: item.subtitle, status: item.status, snoozedUntil: item.snoozed_until, createdAt: item.created_at }));
    const since = iso(startOfDay.getTime());
    const doneCards = boards.flatMap((board) => this.deps.boards.cards(board.id).filter((card) => card.doneAt && card.doneAt >= since)
      .map((card) => ({ kind: 'card' as const, id: card.id, title: `${card.key} ${card.title}`, at: card.doneAt! })));
    const doneItems = (db.prepare(`SELECT id, title, resolved_at FROM inbox_items WHERE resolved_at >= ? ORDER BY resolved_at DESC LIMIT 20`).all(since) as
      Array<{ id: string; title: string; resolved_at: string }>).map((item) => ({ kind: 'item' as const, id: item.id, title: item.title, at: item.resolved_at }));
    const fired = (db.prepare(`SELECT id, text, fired_at FROM schedules WHERE fired_at >= ? ORDER BY fired_at DESC LIMIT 20`).all(since) as
      Array<{ id: string; text: string; fired_at: string }>).map((reminder) => ({ kind: 'reminder' as const, id: reminder.id, title: reminder.text, at: reminder.fired_at }));
    const watching = boards.length === 0 ? 'No boards yet' : `Watching ${boards.length} board${boards.length === 1 ? '' : 's'}`;
    const check = !settings.morningEnabled ? 'morning check off'
      : nextCheck ? `next check ${new Date(nextCheck).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`
        : 'morning check starts once you’ve talked to Dot';
    return {
      sessionId: this.sessionId(),
      settings,
      statusLine: `${watching} · ${check}`,
      nextCheckAt: nextCheck ? iso(nextCheck) : null,
      watchedBoards: boards.map((board) => ({ id: board.id, name: board.name })),
      needsYou,
      working,
      scheduled: this.reminders(),
      doneToday: [...doneCards, ...doneItems, ...fired].sort((a, b) => b.at.localeCompare(a.at)),
    };
  }
}
