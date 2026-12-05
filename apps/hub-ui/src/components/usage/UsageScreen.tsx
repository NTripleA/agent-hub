'use client';

/**
 * Usage (design: Usage): each plan's limits as the CLIs report them, API
 * spend (not connected yet), and where the tokens went by board. Shares are
 * estimates among sessions run through Agent Hub.
 */
import { useEffect, useState } from 'react';

import type { PlanUsage, UsageResponse } from '@contract';
import { api, errorMessage } from '@/lib/api';
import { age } from '@/lib/time';
import { useNow } from '@/lib/use-media';

function resetsIn(iso: string | null, now: number): string {
  if (!iso) {
    return '';
  }
  const ms = Date.parse(iso) - now;
  if (ms <= 0) {
    return 'resets now';
  }
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  if (hours < 24) {
    return `Resets in ${hours ? `${hours}h ` : ''}${minutes}m`;
  }
  return `Resets ${new Date(iso).toLocaleDateString([], { weekday: 'long' })}`;
}

const pct = (share: number | null) => (share === null ? '—' : `${Math.round(share * 100)}%`);

function PlanCard({ plan, now }: { plan: PlanUsage; now: number }) {
  return (
    <section className="usage-card" aria-label={plan.label}>
      <header className="usage-card-head">
        <h2>{plan.label}</h2>
        <span className={`pill${plan.status === 'ok' ? ' on' : plan.status === 'stale' ? ' warn' : ''}`}>
          {plan.status === 'ok' ? (plan.plan ?? 'subscription') : plan.status}
        </span>
      </header>
      {plan.windows.map((window) => (
        <div key={window.label} className="usage-window">
          <div className="usage-window-head"><span>{window.label}</span><strong>{window.percent === null ? '—' : `${Math.round(window.percent)}%`}</strong></div>
          <div className={`usage-bar${(window.percent ?? 0) >= 80 ? ' high' : ''}`} role="meter" aria-label={window.label} aria-valuemin={0} aria-valuemax={100}
            aria-valuenow={window.percent ?? 0}><i style={{ width: `${Math.min(100, window.percent ?? 0)}%` }} /></div>
          <span className="muted small">{resetsIn(window.resetsAt, now)}{(window.percent ?? 0) >= 80 ? ' · above 80%' : ''}</span>
        </div>
      ))}
      {plan.reason ? <p className="hint">{plan.reason}</p> : null}
      {plan.asOf && plan.status !== 'ok' ? <p className="hint">As of {age(plan.asOf, now)} ago</p> : null}
    </section>
  );
}

export function UsageScreen() {
  const now = useNow(30_000);
  const [period, setPeriod] = useState<'week' | 'month'>('week');
  const [data, setData] = useState<UsageResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api.usage(period, refreshing > 0, controller.signal).then((next) => {
      setData(next);
      setError(null);
    }, (failure: unknown) => {
      if (!controller.signal.aborted) {
        setError(errorMessage(failure));
      }
    });
    return () => controller.abort();
  }, [period, refreshing]);

  return (
    <main className="page page-wide usage">
      <header className="usage-head">
        <div>
          <h1>Usage</h1>
          <span className="muted small">{data ? `Updated ${age(data.updatedAt, now) === 'now' ? 'just now' : `${age(data.updatedAt, now)} ago`}` : 'Loading…'}</span>
        </div>
        <div className="chips" role="group" aria-label="Period">
          <button type="button" className="chip" aria-pressed={period === 'week'} onClick={() => setPeriod('week')}>This week</button>
          <button type="button" className="chip" aria-pressed={period === 'month'} onClick={() => setPeriod('month')}>This month</button>
          <button type="button" className="chip" onClick={() => setRefreshing((value) => value + 1)}>Refresh</button>
        </div>
      </header>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {data ? (
        <>
          <div className="usage-grid">
            {data.plans.map((plan) => <PlanCard key={plan.source} plan={plan} now={now} />)}
            <section className="usage-card" aria-label="API keys">
              <header className="usage-card-head"><h2>API keys</h2><span className="pill">not connected</span></header>
              <p className="hint">{data.apiSpend.reason}</p>
            </section>
          </div>

          <section className="section" aria-labelledby="where">
            <h2 id="where">Where it went {data.period === 'week' ? 'this week' : 'this month'}</h2>
            {data.rows.length === 0 ? <p className="muted">No sessions run through Agent Hub in this period yet.</p> : (
              <div className="usage-table" role="table" aria-label="Where it went">
                <div role="row" className="usage-row usage-headrow">
                  <span role="columnheader">Board or chat</span><span role="columnheader">Share of Claude plan</span>
                  <span role="columnheader">Share of ChatGPT plan</span><span role="columnheader">API spend</span>
                </div>
                {data.rows.map((row) => (
                  <div key={row.key} role="row" className="usage-row">
                    <span role="cell">{row.label}</span>
                    <span role="cell" title={`${row.claudeTokens.toLocaleString()} tokens`}>{pct(row.claudeShare)}</span>
                    <span role="cell" title={`${row.codexTokens.toLocaleString()} tokens`}>{pct(row.codexShare)}</span>
                    <span role="cell" className="muted">—</span>
                  </div>
                ))}
              </div>
            )}
            <p className="hint">
              Plan usage is read from each CLI. Shares are estimates: tokens counted from the transcripts of sessions run through Agent Hub (cache reads
              left out), which isn’t exactly how the plans count, and sessions outside the hub aren’t included.
            </p>
          </section>
        </>
      ) : null}
    </main>
  );
}
