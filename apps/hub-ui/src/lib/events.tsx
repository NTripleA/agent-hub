'use client';

/**
 * One `/api/events` socket for the whole app. It keeps the Needs-you count
 * for the nav badge and tells pages when to refetch. Messages carry ids
 * only (contract.ts), so a missed message is harmless: every reconnect
 * triggers a refetch too.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import type { HubChange } from '@contract';

type Listener = (change: HubChange | { type: 'reconnected' }) => void;

type HubEventsValue = {
  connected: boolean;
  /** null until the first message. */
  openCount: number | null;
  subscribe: (listener: Listener) => () => void;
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
      socket.onopen = () => {
        delay = 1000;
        setConnected(true);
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
    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', onVisible);
      if (retry) {
        clearTimeout(retry);
      }
      socket?.close();
    };
  }, []);

  // Stable across renders: a new identity would re-run every subscriber's effect and drop its pending refetch.
  const subscribe = useCallback((listener: Listener) => {
    listeners.current.add(listener);
    return () => {
      listeners.current.delete(listener);
    };
  }, []);

  const value = useMemo<HubEventsValue>(() => ({ connected, openCount, subscribe }), [connected, openCount, subscribe]);

  return <HubEventsContext.Provider value={value}>{children}</HubEventsContext.Provider>;
}

export function useHubEvents(): HubEventsValue {
  const value = useContext(HubEventsContext);
  if (!value) {
    throw new Error('useHubEvents needs HubEventsProvider');
  }
  return value;
}

/** Calls `onChange` (debounced) whenever hub state changes or the socket reconnects. */
export function useHubRefresh(onChange: () => void, delayMs = 120): void {
  const { subscribe } = useHubEvents();
  const latest = useRef(onChange);
  useEffect(() => {
    latest.current = onChange;
  });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = subscribe((change) => {
      if (change.type === 'hello') {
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
  }, [subscribe, delayMs]);
}
