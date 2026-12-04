'use client';

/**
 * Settings so far: approvals, notifications (no-sleep, Telegram) and, since
 * M3, the folders Chats imports from. Boards and accounts come with M4/M5.
 */
import { useEffect, useState } from 'react';

import type { HealthResponse, SettingsResponse } from '@contract';
import { api, errorMessage } from '@/lib/api';
import { useHubRefresh } from '@/lib/events';

export function SettingsScreen() {
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [minutes, setMinutes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [newRoot, setNewRoot] = useState('');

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
          <span className="hint">Pings say what needs you and link here. They never include commands, paths or file contents.</span>
        </div>
      </section>

      <section className="section" aria-labelledby="chat-folders-title" id="chat-folders">
        <h2 id="chat-folders-title">Chat import folders</h2>
        <span className="hint">
          Chats lists Claude Code and Codex sessions from these folders and everything inside them. With none chosen, it lists every
          folder CloudCLI knows. Chats you started or continued in the hub always show.
        </span>
        {settings.chatImportRoots.length === 0 ? (
          <p className="muted small" data-testid="roots-empty">All folders (the default)</p>
        ) : (
          <div className="roots">
            {settings.chatImportRoots.map((root) => (
              <div key={root} className="root-row">
                <span className="mono">{root}</span>
                <button type="button" className="btn btn-ghost btn-small" disabled={busy !== null}
                  onClick={() => void run('roots', async () => {
                    setSettings(await api.updateSettings({ chatImportRoots: settings.chatImportRoots.filter((other) => other !== root) }));
                    return null;
                  })}>
                  Remove
                </button>
              </div>
            ))}
          </div>
        )}
        <form className="field-row" onSubmit={(event) => {
          event.preventDefault();
          const value = newRoot.trim();
          if (!value) {
            return;
          }
          void run('roots', async () => {
            setSettings(await api.updateSettings({ chatImportRoots: [...settings.chatImportRoots, value] }));
            setNewRoot('');
            return null;
          });
        }}>
          <label htmlFor="new-root" className="visually-hidden">Folder to add</label>
          <input id="new-root" className="input input-wide mono" placeholder="~/My Projects" value={newRoot} onChange={(event) => setNewRoot(event.target.value)} />
          <button type="submit" className="btn btn-secondary" disabled={busy !== null || !newRoot.trim()}>Add</button>
        </form>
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
