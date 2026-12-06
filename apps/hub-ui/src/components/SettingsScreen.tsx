'use client';

/**
 * Settings so far: approvals, notifications (no-sleep, Telegram) and, since
 * M3, the folders Chats imports from. Boards and accounts come with M4/M5.
 */
import { useEffect, useState } from 'react';

import Link from 'next/link';

import type { AccountsResponse, BoardSummary, CatalogResponse, DotSettings, HealthResponse, PermissionRuleView, SettingsResponse } from '@contract';
import { api, errorMessage } from '@/lib/api';
import { macSummary, macTone, useMacStatus } from '@/lib/mac';
import { useHubRefresh } from '@/lib/events';
import { ImportFolders } from './chats/ImportFolders';
import { ruleLabel } from '@/lib/chat';

export function SettingsScreen() {
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [minutes, setMinutes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<AccountsResponse | null>(null);
  const [boards, setBoards] = useState<BoardSummary[]>([]);
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [dotDraft, setDotDraft] = useState<DotSettings | null>(null);
  const mac = useMacStatus();

  const [version, setVersion] = useState(0);

  useEffect(() => {
    let current = true;
    Promise.all([api.settings(), api.health()]).then(([nextSettings, nextHealth]) => {
      if (!current) {
        return;
      }
      setSettings(nextSettings);
      setHealth(nextHealth);
      setMinutes((value) => value || String(nextSettings.approvalTimeoutMinutes));
      setLoadError(null);
    }, (failure: unknown) => {
      // Kept apart from `error`, so a background refresh never hides what an action just reported.
      if (current) {
        setLoadError(errorMessage(failure));
      }
    });
    return () => {
      current = false;
    };
  }, [version]);
  useHubRefresh(() => setVersion((value) => value + 1));

  useEffect(() => {
    let current = true;
    api.accounts().then((next) => { if (current) { setAccounts(next); } }, () => undefined);
    api.boards().then((next) => { if (current) { setBoards(next); } }, () => undefined);
    api.catalog().then((next) => { if (current) { setCatalog(next); } }, () => undefined);
    return () => {
      current = false;
    };
  }, []);

  const run = async (label: string, work: () => Promise<string | null>) => {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      setNotice(await work());
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  if (!settings) {
    return <main className="page"><h1>Settings</h1>{loadError ? <p className="form-error" role="alert">{loadError}</p> : <p className="muted">Loading…</p>}</main>;
  }

  const keep = settings.keepAwake;
  const keepPill = keep.active ? { cls: 'pill on', text: 'Active: idle sleep is blocked' }
    : keep.enabled ? { cls: 'pill warn', text: keep.problem ?? 'Starting…' }
    : { cls: 'pill', text: 'Off' };

  return (
    <main className="page">
      <h1>Settings</h1>
      {loadError ? <p className="form-error" role="alert">{loadError}</p> : null}
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {notice ? <p className="status-line done" role="status">{notice}</p> : null}

      <section className="section" aria-labelledby="this-mac">
        <h2 id="this-mac">This Mac</h2>
        <p className={`status-line ${macTone(mac) === 'ok' ? 'done' : macTone(mac) === 'warn' ? 'live' : 'error'}`} data-testid="mac-verdict">
          {mac.power?.verdict ?? macSummary(mac)}
        </p>
        {mac.power ? (
          <dl className="kv">
            <dt>Power</dt><dd>{mac.power.source === 'ac' ? 'Power adapter' : mac.power.source === 'battery' ? `Battery${mac.power.batteryPercent !== null ? `, ${mac.power.batteryPercent}%` : ''}` : 'Unknown'}</dd>
            <dt>External displays</dt><dd>{mac.power.externalDisplays ?? 'unknown'}</dd>
            <dt>Keep-awake</dt><dd>{mac.power.keepAwakeActive ? 'On' : 'Off'}</dd>
            <dt>Last answered</dt><dd>{mac.lastSeen ? new Date(mac.lastSeen).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '—'}</dd>
          </dl>
        ) : null}
        <span className="hint">
          A sleeping Mac can’t take approvals or send pings. Keep-awake stops idle sleep, but closing the lid still sleeps it unless it’s on power with an
          external display.
        </span>
      </section>

      <section className="section" aria-labelledby="approvals">
        <h2 id="approvals">Approvals</h2>
        <div className="field">
          <label htmlFor="timeout" className="label">Pause an unanswered prompt after (minutes)</label>
          <div className="field-row">
            <input id="timeout" className="input" type="number" inputMode="numeric" min={1} max={settings.approvalTimeoutMinutesMax}
              value={minutes} onChange={(event) => setMinutes(event.target.value)} />
            <button type="button" className="btn btn-secondary" disabled={busy !== null || Number(minutes) === settings.approvalTimeoutMinutes}
              onClick={() => void run('timeout', async () => {
                const next = await api.updateSettings({ approvalTimeoutMinutes: Number(minutes) });
                setSettings(next);
                return `Saved: prompts pause after ${next.approvalTimeoutMinutes} minutes.`;
              })}>
              Save
            </button>
          </div>
          <span className="hint">
            When nobody answers a live prompt in time, the hub pauses the session instead of denying it, and the item waits here.
            At most {settings.approvalTimeoutMinutesMax} minutes, so the pause always happens before CloudCLI gives up on its own.
          </span>
        </div>
      </section>

      <section className="section" aria-labelledby="notifications">
        <h2 id="notifications">Notifications</h2>
        <label className="toggle">
          <input type="checkbox" checked={keep.enabled} disabled={busy !== null}
            onChange={(event) => {
              const enabled = event.target.checked;
              const before = settings;
              // Show the change at once; the server's answer (or the error) settles it.
              setSettings({ ...settings, keepAwake: { ...settings.keepAwake, enabled } });
              void run('keep', async () => {
                try {
                  setSettings(await api.updateSettings({ keepAwake: enabled }));
                } catch (failure) {
                  setSettings(before);
                  throw failure;
                }
                return null;
              });
            }} />
          <span>
            Keep the Mac awake while hub-helper runs
            <br />
            <span className="hint">
              Stops idle sleep, so an approval from your phone still lands when you’ve walked away. A closed lid or a low battery still
              sleeps the Mac.
            </span>
          </span>
        </label>
        <div><span className={keepPill.cls} data-testid="keep-awake-state">{keepPill.text}</span></div>

        <div className="field">
          <div className="field-row">
            <span>Telegram pings</span>
            <span className={settings.telegram.configured ? 'pill on' : 'pill'}>{settings.telegram.configured ? 'Set up' : 'Not set up'}</span>
          </div>
          {settings.telegram.configured ? (
            <div>
              <button type="button" className="btn btn-secondary" disabled={busy !== null}
                onClick={() => void run('telegram', async () => {
                  const result = await api.testTelegram();
                  return result.sent ? 'Test ping sent. Check Telegram.' : `Telegram didn’t take it: ${result.error ?? 'unknown error'}`;
                })}>
                {busy === 'telegram' ? 'Sending…' : 'Send a test ping'}
              </button>
            </div>
          ) : (
            <span className="hint">Add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to services/hub-helper/.env, then restart hub-helper.</span>
          )}
          {settings.telegram.configured ? (
            <>
              <label className="toggle">
                <input type="checkbox" checked={settings.telegram.enabled} disabled={busy !== null}
                  onChange={(event) => {
                    const enabled = event.target.checked;
                    const before = settings;
                    // Show the change at once; the server's answer (or the error) settles it.
                    setSettings({ ...settings, telegram: { ...settings.telegram, enabled } });
                    void run('tg', async () => {
                      try {
                        setSettings(await api.updateSettings({ telegramEnabled: enabled }));
                      } catch (failure) {
                        setSettings(before);
                        throw failure;
                      }
                      return null;
                    });
                  }} />
                <span>Send Telegram pings</span>
              </label>
              <div className="field-row">
                <label htmlFor="tg-detail">What a ping says</label>
                <select id="tg-detail" className="input input-auto" value={settings.telegram.detail} disabled={busy !== null}
                  onChange={(event) => void run('tg', async () => {
                    setSettings(await api.updateSettings({ telegramDetail: event.target.value as 'titles' | 'minimal' }));
                    return null;
                  })}>
                  <option value="titles">The title and what’s needed</option>
                  <option value="minimal">Only what’s needed (no titles)</option>
                </select>
              </div>
              <div className="field-row">
                <label htmlFor="tg-delay">Ping about an approval after</label>
                <select id="tg-delay" className="input input-auto" value={settings.telegram.approvalDelayMinutes} disabled={busy !== null}
                  onChange={(event) => void run('tg', async () => {
                    setSettings(await api.updateSettings({ telegramApprovalDelayMinutes: Number(event.target.value) }));
                    return null;
                  })}>
                  {[0, 1, 2, 5, 10, 15].map((value) => <option key={value} value={value}>{value === 0 ? 'right away' : `${value} min`}</option>)}
                </select>
              </div>
              <span className="hint">Only if it’s still unanswered then, and not while you have the hub open in front of you.</span>
            </>
          ) : null}
          <span className="hint">Pings say what needs you and link here. They never include commands, paths or file contents.</span>
        </div>
      </section>

      <RememberedPermissions />

      <DotSection settings={settings.dot} draft={dotDraft ?? settings.dot} setDraft={setDotDraft} boards={boards} catalog={catalog} busy={busy !== null}
        onSave={(patch) => void run('dot', async () => {
          setSettings(await api.updateSettings({ dot: patch }));
          setDotDraft(null);
          return 'Saved Dot’s settings.';
        })}
        onMorningCheck={() => void run('dot', async () => { await api.morningCheck(); return 'Dot is writing the morning summary. Open Dot to read it.'; })} />

      <section className="section" aria-labelledby="chat-folders-title" id="chat-folders">
        <h2 id="chat-folders-title">Chat import folders</h2>
        <span className="hint">
          Chats lists Claude Code and Codex sessions from these folders and everything inside them. With none chosen, it lists every
          folder CloudCLI knows. Chats you started or continued in the hub always show.
        </span>
        <ImportFolders roots={settings.chatImportRoots} busy={busy !== null}
          onChange={(roots) => void run('roots', async () => {
            setSettings(await api.updateSettings({ chatImportRoots: roots }));
            return null;
          })} />
      </section>

      <section className="section" aria-labelledby="accounts">
        <h2 id="accounts">Accounts</h2>
        <span className="hint">Read from each CLI’s login. API keys aren’t used yet.</span>
        {accounts ? (
          <dl className="kv">
            {accounts.agents.map((entry) => (
              <div key={entry.agent} className="kv-pair">
                <dt>{entry.label}</dt>
                <dd>
                  {entry.installed ? `${entry.version ?? 'installed'} · ${entry.billedTo}` : 'not installed'}
                  {entry.detail ? <span className="muted"> · {entry.detail}</span> : null}
                </dd>
              </div>
            ))}
          </dl>
        ) : <p className="muted small">Loading…</p>}
        <Link href="/usage/">Usage and plan limits</Link>
      </section>

      {health ? (
        <section className="section" aria-labelledby="connection">
          <h2 id="connection">Connection</h2>
          <dl className="kv">
            <dt>CloudCLI</dt>
            <dd>{health.cloudcli.socketConnected ? 'Connected' : 'Not connected'} <span className="muted">({health.cloudcli.url})</span></dd>
            <dt>CloudCLI’s own timeout</dt>
            <dd>{health.cloudcli.approvalTimeoutMinutes} minutes</dd>
          </dl>
          {health.cloudcli.configStale ? (
            <p className="status-line error" role="alert">CloudCLI’s .env changed after it started. Restart CloudCLI to apply it.</p>
          ) : null}
        </section>
      ) : null}
    </main>
  );
}

function DotSection({ settings, draft, setDraft, boards, catalog, busy, onSave, onMorningCheck }: {
  settings: DotSettings; draft: DotSettings; setDraft: (next: DotSettings) => void; boards: BoardSummary[]; catalog: CatalogResponse | null; busy: boolean;
  onSave: (patch: Partial<DotSettings>) => void; onMorningCheck: () => void;
}) {
  const claude = catalog?.agents.find((entry) => entry.agent === 'claude');
  const efforts = claude?.models.find((model) => model.value === draft.model)?.efforts ?? claude?.models[0]?.efforts ?? [];
  const set = (patch: Partial<DotSettings>) => setDraft({ ...draft, ...patch });
  const dirty = JSON.stringify(draft) !== JSON.stringify(settings);
  return (
    <section className="section" aria-labelledby="dot-title" id="dot">
      <h2 id="dot-title">Dot</h2>
      <div className="field">
        <label htmlFor="dot-folder" className="label">Folder</label>
        <input id="dot-folder" className="input input-wide mono" value={draft.folder} onChange={(event) => set({ folder: event.target.value })} />
        <span className="hint">Dot works here and keeps its memory as files (MEMORY.md). Keep it outside your repos.</span>
      </div>
      <div className="field-row wrap">
        <label htmlFor="dot-model">Model</label>
        <select id="dot-model" className="input input-auto" value={draft.model ?? ''} onChange={(event) => set({ model: event.target.value || null, effort: null })}>
          <option value="">default</option>
          {claude?.models.filter((model) => model.value !== 'default').map((model) => <option key={model.value} value={model.value}>{model.value}</option>)}
        </select>
        <label htmlFor="dot-effort">Effort</label>
        <select id="dot-effort" className="input input-auto" value={draft.effort ?? ''} onChange={(event) => set({ effort: event.target.value || null })}>
          <option value="">default</option>
          {efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
        </select>
      </div>
      <div className="field-row wrap">
        <label className="toggle">
          <input type="checkbox" checked={draft.quietStart !== null} onChange={(event) => set(event.target.checked ? { quietStart: '22:00', quietEnd: '07:00' } : { quietStart: null, quietEnd: null })} />
          <span>Quiet hours</span>
        </label>
        {draft.quietStart !== null ? (
          <>
            <label htmlFor="quiet-start" className="visually-hidden">Quiet from</label>
            <input id="quiet-start" type="time" className="input input-auto" value={draft.quietStart} onChange={(event) => set({ quietStart: event.target.value })} />
            <span>to</span>
            <label htmlFor="quiet-end" className="visually-hidden">Quiet until</label>
            <input id="quiet-end" type="time" className="input input-auto" value={draft.quietEnd ?? '07:00'} onChange={(event) => set({ quietEnd: event.target.value })} />
          </>
        ) : null}
      </div>
      <span className="hint">No reminder pings during quiet hours; they arrive when the quiet hours end.</span>
      <div className="field-row wrap">
        <label className="toggle">
          <input type="checkbox" checked={draft.morningEnabled} onChange={(event) => set({ morningEnabled: event.target.checked })} />
          <span>Morning summary at</span>
        </label>
        <label htmlFor="morning-at" className="visually-hidden">Morning summary time</label>
        <input id="morning-at" type="time" className="input input-auto" value={draft.morningAt} disabled={!draft.morningEnabled} onChange={(event) => set({ morningAt: event.target.value })} />
        <button type="button" className="btn btn-ghost btn-small" disabled={busy} onClick={onMorningCheck}>Run it now</button>
      </div>
      <span className="hint">Once a day Dot reads what happened on your boards overnight and writes you a short summary (one Claude turn). It starts after you’ve talked to Dot once.</span>
      {boards.length > 0 ? (
        <fieldset className="field deps">
          <legend className="label">Boards Dot watches <span className="muted">· none ticked means all</span></legend>
          {boards.map((board) => (
            <label key={board.id} className="toggle small">
              <input type="checkbox" checked={draft.watchedBoards.includes(board.id)}
                onChange={(event) => set({ watchedBoards: event.target.checked ? [...draft.watchedBoards, board.id] : draft.watchedBoards.filter((id) => id !== board.id) })} />
              <span>{board.name}</span>
            </label>
          ))}
        </fieldset>
      ) : null}
      <div className="buttons">
        <button type="button" className="btn btn-secondary" disabled={busy || !dirty} onClick={() => onSave(draft)}>Save Dot settings</button>
      </div>
    </section>
  );
}

/** Settings → Remembered permissions: what "Always allow" stored, and a way to forget each. */
function RememberedPermissions() {
  const [rules, setRules] = useState<PermissionRuleView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api.permissionRules(controller.signal).then((next) => setRules(next.rules), (failure: unknown) => {
      if (!controller.signal.aborted) {
        setError(errorMessage(failure));
      }
    });
    return () => controller.abort();
  }, [version]);
  return (
    <section className="section" aria-labelledby="remembered-title" id="remembered">
      <h2 id="remembered-title">Remembered permissions</h2>
      <span className="hint">
        What “Always allow” remembered. The hub answers these prompts itself and tells Claude it may run them. Pushes, pull requests, uploads,
        installs and changes outside a chat’s folder are never remembered.
      </span>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {rules && rules.length === 0 ? <p className="muted small">Nothing yet.</p> : null}
      {rules && rules.length > 0 ? (
        <div className="roots">
          {rules.map((rule) => (
            <div key={rule.id} className="root-row">
              <span className="mono" title={rule.rule}>{ruleLabel(rule.rule)}</span>
              <span className="muted small">{rule.scope === 'global' ? 'every chat' : rule.threadTitle ?? 'one chat'}</span>
              <button type="button" className="btn btn-ghost btn-small"
                onClick={() => api.forgetRule(rule.id).then(() => setVersion((value) => value + 1), (failure: unknown) => setError(errorMessage(failure)))}>
                Forget
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
