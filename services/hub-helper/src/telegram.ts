/**
 * Telegram pings (BUILD-PLAN.md D4): a title, what's needed, and a tailnet
 * link. Never commands, file paths or tool input: Telegram's servers see
 * everything sent. Outbound only; nothing listens for Telegram.
 */
import { getSetting, iso, newId, type Clock, type Db } from './db.js';
import type { Logger } from './log.js';

export type Ping = {
  /** Unique per ping; a repeat with the same key is not sent again. */
  dedupeKey: string;
  targetKind: 'approval' | 'inbox_item' | 'card' | 'reminder' | 'dot';
  targetId: string;
  /** Short title: a card key and title, or a session title. */
  title: string;
  /** What's needed, e.g. "approval requested". */
  need: string;
  /** Path under HUB_PUBLIC_URL to open, e.g. `/inbox/<id>`. */
  linkPath?: string;
  /** Sent even when pings are turned off (the Settings test). */
  force?: boolean;
};

export const TELEGRAM_ENABLED_KEY = 'telegram.enabled';
export const TELEGRAM_DETAIL_KEY = 'telegram.detail';
/** Minutes an approval waits before it's pinged (approvals/service.ts pingOverdue). */
export const TELEGRAM_DELAY_KEY = 'telegram.approval_delay_minutes';
export const DEFAULT_TELEGRAM_DELAY_MINUTES = 5;
export type PingDetail = 'titles' | 'minimal';

export interface Notifier {
  notify(ping: Ping): Promise<void>;
}

export type TelegramTransport = (url: string, body: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json: unknown }>;

const defaultTransport: TelegramTransport = async (url, body) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  return { ok: response.ok, status: response.status, json: await response.json().catch(() => null) };
};

const MAX_TITLE = 120;

/** `minimal` leaves the title out: only what's needed and the link reach Telegram. */
export function formatPing(ping: Ping, publicUrl: string | null, detail: PingDetail = 'titles'): string {
  const title = ping.title.length > MAX_TITLE ? `${ping.title.slice(0, MAX_TITLE - 1)}…` : ping.title;
  const link = publicUrl && ping.linkPath ? `\n${publicUrl.replace(/\/$/, '')}${ping.linkPath}` : '';
  return detail === 'minimal' ? `Agent Hub · ${ping.need}${link}` : `Agent Hub · needs you\n${title}\n${ping.need}${link}`;
}

export class TelegramNotifier implements Notifier {
  constructor(
    private readonly db: Db,
    private readonly config: { botToken: string; chatId: string } | null,
    private readonly publicUrl: string | null,
    private readonly log: Logger,
    private readonly transport: TelegramTransport = defaultTransport,
    private readonly clock: Clock = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  get configured(): boolean {
    return this.config !== null;
  }

  /** Sends the ping unless it was already sent. Never throws; failures are logged and recorded. */
  async notify(ping: Ping): Promise<void> {
    if (!this.config) {
      return;
    }
    if (!ping.force && !getSetting<boolean>(this.db, TELEGRAM_ENABLED_KEY, true)) {
      return;
    }
    const already = this.db.prepare("SELECT 1 FROM notifications WHERE dedupe_key = ? AND status = 'sent'").get(ping.dedupeKey);
    if (already) {
      return;
    }
    // The bot token is part of Telegram's URL: build it here and never log it.
    const url = `https://api.telegram.org/bot${this.config.botToken}/sendMessage`;
    const detail = getSetting<PingDetail>(this.db, TELEGRAM_DETAIL_KEY, 'titles');
    const body = { chat_id: this.config.chatId, text: formatPing(ping, this.publicUrl, detail), disable_web_page_preview: true };
    let lastError = '';
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const result = await this.transport(url, body);
        if (result.ok) {
          const messageId = (result.json as { result?: { message_id?: number } } | null)?.result?.message_id;
          this.record(ping, 'sent', messageId === undefined ? null : String(messageId), null);
          return;
        }
        lastError = `Telegram answered HTTP ${result.status}`;
        if (result.status >= 400 && result.status < 500 && result.status !== 429) {
          break;
        }
      } catch (error) {
        // A network error can quote the URL, and the URL contains the bot token.
        lastError = (error as Error).message.split(this.config.botToken).join('[redacted]');
      }
      await this.sleep(1000 * 2 ** (attempt - 1));
    }
    this.log.warn('telegram ping failed', { dedupeKey: ping.dedupeKey, error: lastError });
    this.record(ping, 'failed', null, lastError);
  }

  private record(ping: Ping, status: 'sent' | 'failed', messageId: string | null, error: string | null): void {
    this.db.prepare(`INSERT INTO notifications (id, channel, target_kind, target_id, dedupe_key, status, provider_message_id, error, created_at)
                     VALUES (?, 'telegram', ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(dedupe_key) DO UPDATE SET status = excluded.status, provider_message_id = excluded.provider_message_id,
                       error = excluded.error, created_at = excluded.created_at`)
      .run(newId(this.clock()), ping.targetKind, ping.targetId, ping.dedupeKey, status, messageId, error, iso(this.clock()));
  }
}
