import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import WebSocket from 'ws';

import type { Logger } from '../log.js';
import type { CloudCliTokens } from './credentials.js';
import type { CloudCliRest } from './rest.js';

/** A frame CloudCLI sends on `/ws`: a normalized provider event or a gateway event, keyed by `kind`. */
export type CloudCliEvent = {
  kind: string;
  sessionId?: string | null;
  seq?: number;
  [key: string]: unknown;
};

export type PendingPermission = {
  requestId: string;
  toolName: string;
  input: unknown;
  sessionId: string;
  receivedAt: string;
};

export type ChatSubscribed = CloudCliEvent & {
  kind: 'chat_subscribed';
  sessionId: string;
  isProcessing: boolean;
  lastSeq: number;
  pendingPermissions: PendingPermission[];
};

/** What the approval interceptor needs from the socket; the tests provide a fake. */
export interface SessionChannel extends EventEmitter {
  readonly connected: boolean;
  /** Sends a client frame; throws when not connected so the caller can retry. */
  send(frame: Record<string, unknown>): void;
  /**
   * Sends `chat.send` and waits briefly for a refusal. Resolves when none came
   * (the run started), rejects with the protocol error code otherwise.
   */
  sendMessage(sessionId: string, content: string, options: Record<string, unknown>): Promise<void>;
  /**
   * Sends `chat.steer`: the message goes into the running turn and Claude reads it at its next step. Resolves
   * `accepted`, or `unavailable` when no turn could take it (the run ended, or the agent can't be steered).
   */
  steerMessage(sessionId: string, content: string, options: Record<string, unknown>): Promise<'accepted' | 'unavailable'>;
  subscribe(sessionIds: string[]): void;
}

const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 15_000;
const RUNNING_POLL_MS = 3_000;
const SEND_REFUSAL_WINDOW_MS = 1_500;
const STEER_ANSWER_MS = 5_000;

/**
 * hub-helper's one connection to CloudCLI's chat socket.
 *
 * - Authenticates with an `Authorization` header (never `?token=`), with a
 *   fresh token per connection; CloudCLI checks it only at the upgrade.
 * - Keeps every running session subscribed: polls `/running` and subscribes
 *   new ids, and re-subscribes everything after a reconnect with the last seq
 *   it saw, so CloudCLI replays only what was missed.
 * - Emits `event` for every frame, `subscribed` for `chat_subscribed`,
 *   `open` and `close`.
 */
export class CloudCliSocket extends EventEmitter implements SessionChannel {
  private ws: WebSocket | null = null;
  private stopped = false;
  private backoffMs = RECONNECT_MIN_MS;
  private pollTimer: NodeJS.Timeout | null = null;
  private readonly lastSeq = new Map<string, number>();

  constructor(
    private readonly baseUrl: string,
    private readonly tokens: CloudCliTokens,
    private readonly rest: CloudCliRest,
    private readonly log: Logger,
  ) {
    super();
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  start(): void {
    this.stopped = false;
    this.connect();
    this.pollTimer = setInterval(() => void this.pollRunning(), RUNNING_POLL_MS);
    this.pollTimer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
    }
    this.ws?.close();
  }

  send(frame: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('CloudCLI socket is not connected');
    }
    this.ws.send(JSON.stringify(frame));
  }

  sendMessage(sessionId: string, content: string, options: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
      const onEvent = (event: CloudCliEvent) => {
        if (event.kind === 'protocol_error' && event.sessionId === sessionId) {
          cleanup();
          reject(Object.assign(new Error(String(event.error ?? 'CloudCLI refused the message')), { code: event.code }));
        }
      };
      const timer = setTimeout(() => { cleanup(); resolve(); }, SEND_REFUSAL_WINDOW_MS);
      const cleanup = () => { clearTimeout(timer); this.off('event', onEvent); };
      this.on('event', onEvent);
      try {
        this.send({ type: 'chat.send', sessionId, content, options });
        this.track(sessionId);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  steerMessage(sessionId: string, content: string, options: Record<string, unknown>): Promise<'accepted' | 'unavailable'> {
    const messageId = randomUUID();
    return new Promise((resolve, reject) => {
      const onEvent = (event: CloudCliEvent) => {
        if (event.messageId !== messageId) {
          return;
        }
        if (event.kind === 'chat_steer_accepted') {
          cleanup();
          resolve('accepted');
        } else if (event.kind === 'protocol_error') {
          cleanup();
          resolve('unavailable');
        }
      };
      // No answer in time: CloudCLI may still deliver it, so don't send it again; say it went in.
      const timer = setTimeout(() => { cleanup(); resolve('accepted'); }, STEER_ANSWER_MS);
      const cleanup = () => { clearTimeout(timer); this.off('event', onEvent); };
      this.on('event', onEvent);
      try {
        this.send({ type: 'chat.steer', sessionId, messageId, content, options });
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  subscribe(sessionIds: string[]): void {
    const fresh = sessionIds.filter((id) => !this.lastSeq.has(id));
    for (const id of fresh) {
      this.lastSeq.set(id, 0);
    }
    if (fresh.length > 0 && this.connected) {
      this.send({ type: 'chat.subscribe', sessions: fresh.map((sessionId) => ({ sessionId, lastSeq: 0 })) });
    }
  }

  private track(sessionId: string): void {
    if (!this.lastSeq.has(sessionId)) {
      this.lastSeq.set(sessionId, 0);
    }
  }

  private connect(): void {
    if (this.stopped) {
      return;
    }
    const url = `${this.baseUrl.replace(/^http/, 'ws')}/ws`;
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${this.tokens.get()}` } });
    this.ws = ws;

    ws.on('open', () => {
      this.backoffMs = RECONNECT_MIN_MS;
      this.log.info('cloudcli socket connected');
      if (this.lastSeq.size > 0) {
        ws.send(JSON.stringify({
          type: 'chat.subscribe',
          sessions: [...this.lastSeq].map(([sessionId, lastSeq]) => ({ sessionId, lastSeq })),
        }));
      }
      this.emit('open');
      void this.pollRunning();
    });

    ws.on('message', (raw) => {
      let event: CloudCliEvent;
      try {
        event = JSON.parse(raw.toString()) as CloudCliEvent;
      } catch {
        return;
      }
      if (event.sessionId && typeof event.seq === 'number' && event.seq > (this.lastSeq.get(event.sessionId) ?? 0)) {
        this.lastSeq.set(event.sessionId, event.seq);
      }
      if (event.kind === 'chat_subscribed') {
        const subscribed = event as ChatSubscribed;
        if (subscribed.isProcessing) {
          this.lastSeq.set(subscribed.sessionId, Math.min(this.lastSeq.get(subscribed.sessionId) ?? 0, subscribed.lastSeq));
        } else {
          // Nothing running: stop re-subscribing it. If it starts again, /running brings it back within one poll.
          this.lastSeq.delete(subscribed.sessionId);
        }
        this.emit('subscribed', subscribed);
      }
      if (event.kind === 'complete' && event.sessionId) {
        // The run's writer keeps this socket attached for any background work; the next run starts at seq 1.
        this.lastSeq.delete(event.sessionId);
      }
      this.emit('event', event);
    });

    ws.on('error', (error) => this.log.warn('cloudcli socket error', { error }));
    ws.on('unexpected-response', (_request, response) => this.log.warn('cloudcli socket refused', { status: response.statusCode }));
    ws.on('close', () => {
      if (this.ws === ws) {
        this.ws = null;
      }
      this.emit('close');
      if (!this.stopped) {
        const delay = this.backoffMs;
        this.backoffMs = Math.min(this.backoffMs * 2, RECONNECT_MAX_MS);
        setTimeout(() => this.connect(), delay).unref();
      }
    });
  }

  private async pollRunning(): Promise<void> {
    if (!this.connected) {
      return;
    }
    try {
      const running = await this.rest.running();
      this.subscribe(running.map((session) => session.sessionId));
    } catch (error) {
      this.log.warn('could not list running CloudCLI sessions', { error });
    }
  }
}
