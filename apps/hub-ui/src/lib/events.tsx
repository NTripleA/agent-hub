'use client';

/**
 * One `/api/events` socket for the whole app. It keeps the Needs-you count
 * for the nav badge and tells pages when to refetch. Messages carry ids
 * only (contract.ts), so a missed message is harmless: every reconnect
 * triggers a refetch too.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import type { ChatMessage, ClientFrame, HubChange } from '@contract';

type Listener = (change: HubChange | { type: 'reconnected' }) => void;

type HubEventsValue = {
  connected: boolean;
  /** null until the first message. */
  openCount: number | null;
  subscribe: (listener: Listener) => () => void;
  /** Asks for live events of these sessions until the returned function is called. */
  watch: (sessionIds: string[]) => () => void;
};

const HubEventsContext = createContext<HubEventsValue | null>(null);

function eventsUrl(): string {
  const { protocol, hostname, port, host } = window.location;
  // `next dev` serves the UI on :3000; the socket goes straight to hub-helper.
  if (port === '3000') {
    return `ws://${hostname}:3100/api/events`;
  }
  return `${protocol === 'https:' ? 'wss' : 'ws'}://${host}/api/events`;
}

export function HubEventsProvider({ children }: { children: ReactNode }) {
  const [connected, setConnected] = useState(true);
  const [openCount, setOpenCount] = useState<number | null>(null);
  const listeners = useRef(new Set<Listener>());
  const socketRef = useRef<WebSocket | null>(null);
  // Every watcher's sessions; the socket is told the union whenever it changes or reconnects.
  const watchers = useRef(new Map<number, string[]>());
  const watcherSeq = useRef(0);

  const sendWatch = useCallback(() => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      const frame: ClientFrame = { type: 'watch', sessionIds: [...new Set([...watchers.current.values()].flat())] };
      socket.send(JSON.stringify(frame));
    }
  }, []);

  useEffect(() => {
    let socket: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let delay = 1000;
    let stopped = false;
    let everConnected = false;

    const emit = (change: HubChange | { type: 'reconnected' }) => {
      for (const listener of listeners.current) {
        listener(change);
      }
    };

    const connect = () => {
      socket = new WebSocket(eventsUrl());
      socketRef.current = socket;
      socket.onopen = () => {
        delay = 1000;
        setConnected(true);
        sendWatch();
        present();
        if (everConnected) {
          emit({ type: 'reconnected' });
        }
        everConnected = true;
      };
      socket.onmessage = (message) => {
        let change: HubChange;
        try {
          change = JSON.parse(String(message.data)) as HubChange;
        } catch {
          return;
        }
        if ('openCount' in change) {
          setOpenCount(change.openCount);
        }
        emit(change);
      };
      socket.onclose = () => {
        if (stopped) {
          return;
        }
        setConnected(false);
        retry = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 10_000);
      };
    };

    // Phones suspend background tabs; reconnect as soon as the page is visible again.
    const onVisible = () => {
      if (document.visibilityState === 'visible' && socket?.readyState === WebSocket.CLOSED) {
        if (retry) {
          clearTimeout(retry);
        }
        delay = 1000;
        connect();

      }
    };

    connect();
    document.addEventListener('visibilitychange', onVisible);

    // "I'm here": while a hub page is in front of you, Telegram holds approval pings (they'd tell you what you're looking at).
    const present = () => {
      if (document.visibilityState === 'visible' && document.hasFocus() && socket?.readyState === WebSocket.OPEN) {
        const frame: ClientFrame = { type: 'presence' };
        socket.send(JSON.stringify(frame));
      }
    };
    const heartbeat = setInterval(present, 30_000);
    window.addEventListener('focus', present);
    return () => {
      stopped = true;
      clearInterval(heartbeat);
      window.removeEventListener('focus', present);
      document.removeEventListener('visibilitychange', onVisible);
      if (retry) {
        clearTimeout(retry);
      }
      socket?.close();
      socketRef.current = null;
    };
  }, [sendWatch]);

  const watch = useCallback((sessionIds: string[]) => {
    watcherSeq.current += 1;
    const id = watcherSeq.current;
    watchers.current.set(id, sessionIds);
    sendWatch();
    return () => {
      watchers.current.delete(id);
      sendWatch();
    };
  }, [sendWatch]);

  // Stable across renders: a new identity would re-run every subscriber's effect and drop its pending refetch.
  const subscribe = useCallback((listener: Listener) => {
    listeners.current.add(listener);
    return () => {
      listeners.current.delete(listener);
    };
  }, []);

  const value = useMemo<HubEventsValue>(() => ({ connected, openCount, subscribe, watch }), [connected, openCount, subscribe, watch]);

  return <HubEventsContext.Provider value={value}>{children}</HubEventsContext.Provider>;
}

export function useHubEvents(): HubEventsValue {
  const value = useContext(HubEventsContext);
  if (!value) {
    throw new Error('useHubEvents needs HubEventsProvider');
  }
  return value;
}

type ChangeType = HubChange['type'] | 'reconnected';

/**
 * Calls `onChange` (debounced) whenever hub state changes or the socket reconnects. Live chat events never count:
 * they come several a second during a run. `only` narrows it to some change types.
 */
export function useHubRefresh(onChange: () => void, delayMs = 120, only?: ChangeType[]): void {
  const { subscribe } = useHubEvents();
  const latest = useRef(onChange);
  const filter = only?.join(',') ?? '';
  useEffect(() => {
    latest.current = onChange;
  });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const allowed = filter ? new Set(filter.split(',')) : null;
    const off = subscribe((change) => {
      if (change.type === 'hello' || change.type === 'session.event' || (allowed && !allowed.has(change.type))) {
        return;
      }
      if (timer) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => latest.current(), delayMs);
    });
    return () => {
      off();
      if (timer) {
        clearTimeout(timer);
      }
    };
  }, [subscribe, delayMs, filter]);
}

/** Live events of these sessions (BUILD-PLAN.md M3: the thread view). Includes what the current run already did. */
export function useSessionEvents(sessionIds: string[], onEvent: (sessionId: string, event: ChatMessage) => void): void {
  const { subscribe, watch } = useHubEvents();
  const latest = useRef(onEvent);
  const key = sessionIds.join(',');
  useEffect(() => {
    latest.current = onEvent;
  });
  useEffect(() => {
    if (!key) {
      return undefined;
    }
    const ids = new Set(key.split(','));
    const off = subscribe((change) => {
      if (change.type === 'session.event' && ids.has(change.sessionId)) {
        latest.current(change.sessionId, change.event);
      }
    });
    const unwatch = watch([...ids]);
    return () => {
      unwatch();
      off();
    };
  }, [key, subscribe, watch]);
}
