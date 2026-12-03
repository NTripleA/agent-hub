'use client';

/**
 * The Needs-you inbox (designs: Inbox, InboxPhone). One data model, two
 * layouts: a list and a pane at 900 px and up; below that, the selected item
 * as a card on top and the rest under "Also waiting".
 *
 * Selection lives in `?item=<id>`, so ping links (/inbox/<id>, redirected by
 * hub-helper) open straight onto the item. Every hub change refetches.
 */
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';

import type { InboxCategory, InboxDetail, InboxListItem, InboxListResponse } from '@contract';
import { api, errorMessage, type ListStatus } from '@/lib/api';
import { useHubRefresh } from '@/lib/events';
import { age, countdown, shortWhen } from '@/lib/time';
import { useNow, usePhoneLayout } from '@/lib/use-media';
import { Icon } from '../Icons';
import { ItemDetail } from './ItemDetail';

const CHIPS: Array<{ key: InboxCategory | null; label: string }> = [
  { key: null, label: 'All' },
  { key: 'media', label: 'Media' },
  { key: 'listing', label: 'Listings' },
  { key: 'code', label: 'Code' },
  { key: 'other', label: 'Other' },
];

const KIND_LABEL = { approval: 'approve', review: 'review', question: 'question', error: 'error' } as const;

function eyebrow(item: InboxListItem, now: number): { text: string; urgent: boolean } {
  const where = item.subtitle ? `${item.subtitle} · ` : '';
  if (item.status === 'snoozed' && item.snoozed_until) {
    return { text: `${where}${KIND_LABEL[item.kind]} · snoozed until ${shortWhen(item.snoozed_until)}`, urgent: false };
  }
  if (item.approval_status === 'live' && item.timeout_at) {
    const left = countdown(item.timeout_at, now);
    return { text: `${where}live${left ? ` · pauses in ${left}` : ''}`, urgent: true };
  }
  if (item.status === 'resolved') {
    return { text: `${where}${item.resolution === 'approved' ? 'approved' : item.resolution === 'sent_back' ? 'sent back' : 'closed'} · ${age(item.resolved_at ?? item.created_at, now)}`, urgent: false };
  }
  return { text: `${where}${KIND_LABEL[item.kind]} · ${age(item.created_at, now)}`, urgent: item.kind === 'approval' };
}

function readItemParam(): string | null {
  return new URLSearchParams(window.location.search).get('item');
}

function writeItemParam(id: string | null): void {
  const url = new URL(window.location.href);
  if (id) {
    url.searchParams.set('item', id);
  } else {
    url.searchParams.delete('item');
  }
  window.history.replaceState(window.history.state, '', url);
}

export function InboxScreen() {
  const phone = usePhoneLayout();
  const now = useNow(1000);
  const [status, setStatus] = useState<ListStatus>('active');
  const [category, setCategory] = useState<InboxCategory | null>(null);
  const [list, setList] = useState<InboxListResponse | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  // A ping link (/inbox/<id> → /inbox/?item=<id>) opens straight onto its item.
  const [selectedId, setSelectedId] = useState<string | null>(() => (typeof window === 'undefined' ? null : readItemParam()));
  const [detail, setDetail] = useState<InboxDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  // Every hub change bumps this; both fetches below re-run, and a stale answer is aborted, never applied.
  const [version, setVersion] = useState(0);
  const pinned = useRef(selectedId !== null);
  const top = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    api.inbox(status, category, controller.signal).then((next) => {
      setList(next);
      setListError(null);
      setSelectedId((current) => {
        if (current && (pinned.current || next.items.some((item) => item.id === current))) {
          return current;
        }
        return next.items.find((item) => item.status === 'open')?.id ?? next.items[0]?.id ?? current;
      });
    }, (error: unknown) => {
      if (!controller.signal.aborted) {
        setListError(errorMessage(error));
      }
    });
    return () => controller.abort();
  }, [status, category, version]);

  useEffect(() => {
    writeItemParam(selectedId);
    if (!selectedId) {
      return undefined;
    }
    const controller = new AbortController();
    api.item(selectedId, controller.signal).then((next) => {
      setDetail(next);
      setDetailError(null);
    }, (error: unknown) => {
      if (!controller.signal.aborted) {
        setDetailError(errorMessage(error));
      }
    });
    return () => controller.abort();
  }, [selectedId, version]);

  useHubRefresh(() => setVersion((value) => value + 1));

  const select = (id: string) => {
    pinned.current = true;
    setSelectedId(id);
    if (phone) {
      top.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const items = list?.items ?? [];
  const openCount = list?.openCount ?? 0;
  const waiting = items.filter((item) => item.status !== 'resolved');
  const nextAfter = (id: string) => waiting.find((item) => item.id !== id && item.status === 'open')?.id ?? null;

  const onActed = (what: 'approved' | 'sent_back' | 'snoozed') => {
    if (selectedId && what === 'snoozed') {
      pinned.current = false;
      setSelectedId(nextAfter(selectedId));
    }
    setVersion((value) => value + 1);
  };

  const nextId = selectedId ? nextAfter(selectedId) : null;
  // A detail fetched for an earlier selection is never shown for the current one.
  const shown = detail && detail.item.id === selectedId ? detail : null;
  const historyToggle = (
    <button type="button" className="history-link" onClick={() => {
      pinned.current = false;
      setSelectedId(null);
      setStatus((current) => (current === 'active' ? 'resolved' : 'active'));
    }}>
      {status === 'active' ? 'Show recently resolved' : '← Back to what needs you'}
    </button>
  );

  const emptyText = status === 'resolved' ? 'Nothing resolved yet.' : 'Nothing needs you right now. Approvals, reviews and questions from agents show up here.';

  if (phone === null) {
    return null;
  }

  if (phone) {
    const others = items.filter((item) => item.id !== selectedId);
    return (
      <main className="phone" aria-label="Needs you">
        <div ref={top} />
        <header className="phone-head">
          <h1>{status === 'active' ? 'Needs you' : 'Resolved'}</h1>
          {status === 'active' && openCount ? <span className="badge" aria-label={`${openCount} waiting`}>{openCount}</span> : null}
          <Link href="/settings/" className="icon-btn" aria-label="Settings"><Icon.Settings /></Link>
        </header>
        {listError ? <p className="form-error" role="alert">{listError}</p> : null}
        {shown ? (
          <article className="card" aria-label={shown.item.title}>
            <ItemDetail detail={shown} compact onActed={onActed} onNext={nextId ? () => select(nextId) : null} />
          </article>
        ) : detailError ? <p className="form-error" role="alert">{detailError}</p> : null}
        {list && items.length === 0 ? <p className="empty">{emptyText}</p> : null}
        {others.length ? <div className="also">{status === 'active' ? 'Also waiting' : 'Earlier'}</div> : null}
        {others.map((item) => {
          const line = eyebrow(item, now);
          return (
            <button key={item.id} type="button" className="row-link" onClick={() => select(item.id)}>
              <span>
                <span className="row-title">{item.title}</span>
                <span className="row-sub" style={line.urgent ? { color: 'var(--warn)' } : undefined}>{line.text}</span>
              </span>
              <Icon.Chevron />
            </button>
          );
        })}
        {historyToggle}
      </main>
    );
  }

  return (
    <main className="inbox">
      <section aria-label="Needs you" className="inbox-list">
        <div className="inbox-list-head">
          <h1>{status === 'active' ? 'Needs you' : 'Recently resolved'}</h1>
          {status === 'active' ? <span className="waiting">{openCount} waiting</span> : null}
        </div>
        {status === 'active' ? (
          <div className="chips" role="group" aria-label="Filter by category">
            {CHIPS.filter((chip) => chip.key === null || (list?.counts[chip.key] ?? 0) > 0 || category === chip.key).map((chip) => (
              <button key={chip.label} type="button" className="chip" aria-pressed={category === chip.key}
                onClick={() => setCategory(chip.key)}>
                {chip.label} {list ? list.counts[chip.key ?? 'all'] : ''}
              </button>
            ))}
          </div>
        ) : null}
        {listError ? <p className="form-error" role="alert">{listError}</p> : null}
        {list && items.length === 0 ? <p className="empty">{emptyText}</p> : null}
        {items.map((item) => {
          const line = eyebrow(item, now);
          return (
            <button key={item.id} type="button" className="item" aria-current={item.id === selectedId ? 'true' : undefined}
              onClick={() => select(item.id)}>
              <span className={`item-eyebrow${line.urgent ? ' urgent' : ''}`}>{line.text}</span>
              <span className="item-title">{item.title}</span>
              {item.approval_summary && item.approval_summary !== item.title ? <span className="item-sub mono">{item.approval_summary}</span> : null}
            </button>
          );
        })}
        {historyToggle}
      </section>
      <section aria-label="Details" className="pane">
        {shown ? (
          <ItemDetail detail={shown} onActed={onActed} onNext={nextId ? () => select(nextId) : null} />
        ) : detailError ? (
          <p className="form-error" role="alert">{detailError}</p>
        ) : list && items.length === 0 ? null : (
          <p className="muted">{selectedId ? 'Loading…' : 'Pick an item.'}</p>
        )}
      </section>
    </main>
  );
}
