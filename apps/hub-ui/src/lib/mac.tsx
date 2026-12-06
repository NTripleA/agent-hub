'use client';

/**
 * Is the Mac reachable, and would it stay reachable if you closed the lid?
 * Asks `/api/health` every 20 s (and on reconnect, and when the page comes back to the front) for the power state, and
 * remembers when the hub last answered, so a phone page can say "unreachable
 * since 12:41 AM" once the Mac sleeps (BUILD-PLAN.md section 18).
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

import type { PowerState } from '@contract';
import { api } from './api';
import { useHubEvents } from './events';

type MacStatus = { reachable: boolean; lastSeen: number | null; power: PowerState | null };

const MacContext = createContext<MacStatus>({ reachable: true, lastSeen: null, power: null });

export function MacStatusProvider({ children }: { children: ReactNode }) {
  const { connected } = useHubEvents();
  const [power, setPower] = useState<PowerState | null>(null);
  const [lastSeen, setLastSeen] = useState<number | null>(null);
  const [healthOk, setHealthOk] = useState(true);

  useEffect(() => {
    let current = true;
    // A sleeping Mac doesn't close the phone's socket; it just stops answering. So ask every 20 s and give up after 5.
    const check = () => {
      api.health(AbortSignal.timeout(5000)).then((health) => {
        if (current) {
          setPower(health.power ?? null);
          setLastSeen(Date.now());
          setHealthOk(true);
        }
      }, () => {
        if (current) {
          setHealthOk(false);
        }
      });
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        check();
      }
    };
    check();
    const timer = setInterval(check, 20_000);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      current = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [connected]);

  return <MacContext.Provider value={{ reachable: connected && healthOk, lastSeen, power }}>{children}</MacContext.Provider>;
}

export function useMacStatus(): MacStatus {
  return useContext(MacContext);
}

/** green: reachable and the lid may close; amber: reachable, but closing the lid (or idle) would sleep it; red: unreachable. */
export function macTone(status: MacStatus): 'ok' | 'warn' | 'down' {
  if (!status.reachable) {
    return 'down';
  }
  return status.power && (status.power.lidCloseSleeps !== false || !status.power.keepAwakeActive) ? 'warn' : 'ok';
}

export function macSummary(status: MacStatus): string {
  if (!status.reachable) {
    const since = status.lastSeen ? new Date(status.lastSeen).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : null;
    return `Can’t reach your Mac${since ? ` since ${since}` : ''}. It may be asleep (lid closed?) or off Tailscale.`;
  }
  const power = status.power;
  if (!power) {
    return 'Mac reachable';
  }
  const source = power.source === 'battery' ? `on battery${power.batteryPercent !== null ? ` ${power.batteryPercent}%` : ''}` : power.source === 'ac' ? 'on power' : 'power unknown';
  const lid = power.lidCloseSleeps === false ? 'lid can close' : power.lidCloseSleeps ? 'closing the lid sleeps it' : '';
  return ['Mac awake', source, lid].filter(Boolean).join(' · ');
}

/** A compact chip for page headers (the phone Inbox, Dot). */
export function MacChip() {
  const status = useMacStatus();
  const tone = macTone(status);
  return (
    <span className={`mac-chip ${tone}`} data-testid="mac-chip" title={status.power?.verdict ?? undefined} role="status">
      <i aria-hidden="true" />{macSummary(status)}
    </span>
  );
}
