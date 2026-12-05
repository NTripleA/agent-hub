'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';

import { useHubEvents } from '@/lib/events';
import { Icon } from './Icons';

/**
 * The left rail from the designs. PRs, Schedules and Projects appear in the
 * design but aren't scoped in M0–M5, so they're left out (BUILD-PLAN.md M2).
 * Below 900 px the rail gives way to a bottom tab bar with the screens that
 * work on a phone; a full-screen chat hides it (it has its own back button).
 */
const NAV = [
  { href: '/dot/', label: 'Dot', icon: Icon.Dot },
  { href: '/chats/', label: 'Chats', icon: Icon.Chats },
  { href: '/board/', label: 'Board', icon: Icon.Board },
  { href: '/inbox/', label: 'Inbox', icon: Icon.Inbox },
  { href: '/usage/', label: 'Usage', icon: Icon.Usage },
] as const;

const TABS = [
  { href: '/dot/', label: 'Dot', icon: Icon.Dot },
  { href: '/chats/', label: 'Chats', icon: Icon.Chats },
  { href: '/board/', label: 'Board', icon: Icon.Board },
  { href: '/inbox/', label: 'Inbox', icon: Icon.Inbox },
  { href: '/settings/', label: 'Settings', icon: Icon.Settings },
] as const;

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { openCount, connected } = useHubEvents();
  const current = (href: string) => (pathname === href || pathname === href.slice(0, -1) ? 'page' : undefined);

  useEffect(() => {
    const base = document.title.replace(/^\(\d+\) /, '');
    document.title = openCount ? `(${openCount}) ${base}` : base;
  }, [openCount, pathname]);

  return (
    <div className="shell">
      <nav aria-label="Main" className="rail">
        <div className="rail-logo"><Icon.Logo /></div>
        {NAV.map(({ href, label, icon: Glyph }) => (
          <Link key={href} href={href} aria-current={current(href)}>
            <Glyph />
            {label}
            {href === '/inbox/' && openCount ? <span className="badge" aria-label={`${openCount} waiting`}>{openCount}</span> : null}
          </Link>
        ))}
        <Link href="/settings/" className="rail-bottom" aria-current={current('/settings/')}><Icon.Settings />Settings</Link>
      </nav>
      <div className="content">{children}</div>
      <nav aria-label="Main" className="tabbar">
        {TABS.map(({ href, label, icon: Glyph }) => (
          <Link key={href} href={href} aria-current={current(href)}>
            <Glyph />
            {label}
            {href === '/inbox/' && openCount ? <span className="badge" aria-label={`${openCount} waiting`}>{openCount}</span> : null}
          </Link>
        ))}
      </nav>
      {!connected ? <div className="conn" role="status">Reconnecting to hub-helper…</div> : null}
    </div>
  );
}
