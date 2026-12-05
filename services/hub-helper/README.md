# hub-helper

Agent Hub's local service. It owns the state CloudCLI doesn't have and talks to CloudCLI for everything else.
See `../../BUILD-PLAN.md` for the design.

As of M5 it does:

- the approval flow: live prompts, the timed interrupt, approve and continue the same session, one-time grants;
- Codex approvals: allowlisted commands only, run by the hub;
- the hub tool server (`/mcp`);
- media with HTTP `Range`, and waveform peaks (`ffmpeg`, cached in `~/.agent-hub/peaks`);
- Telegram pings;
- serves the app (`apps/hub-ui`, built to `apps/hub-ui/out`) on the same origin as the API;
- the no-sleep setting (`caffeinate -i` while it runs);
- decisions on reviews and questions are kept until the agent's current turn ends, then delivered (CloudCLI refuses messages
  mid-turn);
- chats (M3): every Claude Code and Codex session CloudCLI knows, grouped by folder; history, live events of the running turn,
  sending, stop, model/effort/mode, clear context, scheduled messages and attachments, all through CloudCLI;
- a session opened in Chats becomes a hub thread only when you first send, schedule or switch agent from the hub; from then on it
  gets the hub's permission handling (the 15-minute pause);
- switching agent within a chat: a handoff summary you can read and edit, then a new linked session, or the earlier session
  resumed when you switch back.

- boards (M4): cards in Draft, Ready, Picked up, Needs you and Done; a dispatcher that starts a worker session per stage when a
  card is Ready (its dependencies done, a worker slot free), and acts on the worker's `report_result`; a spec is reviewed in the
  Inbox before building; each board has an orchestrator (a Claude thread with board tools) that plans cards;
- git for Codex workers: Codex's sandbox can't write `.git`, so the hub puts the folder on the card's branch before a Codex build
  and commits Codex's changes on that branch when it reports done or right before an approved push. Pushing still waits for you.

- Codex installs (requested 2026-12-05): `request_install` with exact versions; the hub builds and runs the install once you approve;
- Dot (M5): a long-lived Claude chat in `~/.agent-hub/dot`, its memory as files there; reminders (Telegram pings outside quiet
  hours); a daily morning summary once you've talked to Dot; tools for reminders, the inbox, board status and the boards by name;
- Usage (M5): the Claude plan through the Agent SDK's usage call (no turn sent; the SDK is the one CloudCLI installed in this repo),
  the ChatGPT plan from the newest Codex session file, and token shares per board from the transcripts of hub sessions;
- Settings (M5): Telegram on/off and detail level, Dot, and read-only accounts.

Chat modes: Claude offers "Ask before acting" (`default`), "Accept edits" and "Plan only"; Codex offers "Work in this folder"
(`acceptEdits`). Claude's `auto` and `bypassPermissions` skip the permission callback, and Codex's `default` can't ask live, so
none of those are offered. "Board rules" comes with boards (M4).

## Requirements

- **Node 22.** The worktree's `.local/node` works: `export PATH="$PWD/../../.local/node/bin:$PATH"`.
- **A running CloudCLI** started from this checkout's build (BUILD-PLAN.md section 11).
- **In CloudCLI's `.env`:**
  - `CLAUDE_TOOL_APPROVAL_TIMEOUT_MS=7200000`. hub-helper refuses to start if it's under 60 minutes.
  - `HUB_MCP_TOKEN=<openssl rand -hex 32>`. Agents read it from CloudCLI's environment, and hub-helper reads it from that file.
  - Restart CloudCLI after changing either.

## Run

```
cp .env.example .env        # then set CLOUDCLI_ENV_PATH to CloudCLI's .env
npm install
npm test
(cd ../../apps/hub-ui && npm install && npm run build)   # the app it serves
npm start                   # http://127.0.0.1:3100
```

Without a build, `/` says the UI isn't built yet; the API works either way. A rebuild needs no restart: files are read from
`apps/hub-ui/out` on each request.

### As a service (optional, D8)

```
npm run service:print       # show the launchd plist without installing
npm run service:install     # ~/Library/LaunchAgents/com.agent-hub.hub-helper.plist, starts now and at login
npm run service:status
npm run service:uninstall
```

It restarts hub-helper after a crash (not after a clean stop), and sets `HUB_SERVICE=1`, which turns the no-sleep setting on by
default. Stop a hub-helper started by hand first: install refuses while port 3100 is taken.

**Startup self-test.** hub-helper reads CloudCLI's `.env` and signing secret (read-only), creates a token, and calls `GET /api/auth/user`.
If any step fails it exits with the step named:

- `cloudcli-env`
- `cloudcli-database`
- `cloudcli-secret`
- `cloudcli-user`
- `cloudcli-approval-timeout`
- `mcp-token`
- `cloudcli-unreachable`
- `cloudcli-token-rejected`

## Security model

- **Loopback only** (`HUB_HOST` refuses anything else).
  - The phone reaches it through `tailscale serve` (tailnet-only HTTPS), and only the login in `HUB_OWNER_TAILSCALE_LOGIN` is accepted
    there.
  - Only a direct request to `127.0.0.1`/`localhost` counts as the desktop. Anything that looks proxied (another `Host`,
    `X-Forwarded-*`, any `Tailscale-*` header) must carry the owner's login, so a tailnet device with no user identity can't pass
    as the desktop.
  - Never use `tailscale funnel`.
- **No framing.** Every response sends `X-Frame-Options: DENY` and `frame-ancestors 'none'`, so no page can overlay the approve
  buttons.
- **No CORS.**
  - Mutations need `X-Hub: 1` and an allowed `Origin`, and the event socket checks `Origin`.
  - So a website open in your browser can't approve anything.
- **CloudCLI tokens** last 15 minutes and live only in memory. They never appear in logs: the logger redacts tokens and auth headers, and
  the socket sends the token in a header, never in the URL.
- **The CloudCLI signing secret** is read from CloudCLI's own files at startup. It isn't copied anywhere.
- **`/mcp` needs `HUB_MCP_TOKEN`.**
  - Every tool also needs a `hub_ref` that matches a session the hub started. Without one, the call does nothing.
  - A Codex or Claude run outside CloudCLI doesn't have the token in its environment.
- **Codex approvals** run only `git push`, `gh pr create`, or a board's registered upload scripts.
  - The command is split into words and run without a shell.
  - Shell syntax is refused when the request comes in.

## Tool registration (BUILD-PLAN.md section 12, D1)

- **Claude:** hub-helper writes `.mcp.json` into the folders it starts sessions in.
  - It adds it to `.git/info/exclude` and never edits an existing `.mcp.json`.
  - The token is referenced as `${HUB_MCP_TOKEN}`, never written.
- **Codex:** one global entry, which you add yourself:

  ```
  npm run codex:status
  npm run codex:register      # backs up ~/.codex/config.toml, appends a marked block
  npm run codex:unregister    # removes exactly that block
  ```

## Phone access (D5)

```
tailscale serve --bg 3100          # https://<this-mac>.<tailnet>.ts.net → http://127.0.0.1:3100, tailnet only
tailscale serve status
tailscale serve --https=443 off    # to stop
```

Then in `.env`: `HUB_OWNER_TAILSCALE_LOGIN` (your login, as `tailscale status --json` shows it) and `HUB_PUBLIC_URL` (the
`https://…ts.net` address; it's also the allowed origin and the link in pings). Restart hub-helper. Never `tailscale funnel`.

## Telegram (optional)

1. Create a bot with @BotFather and put `TELEGRAM_BOT_TOKEN` in `.env`.
2. Message the bot once, then run `npm run telegram:chat-id` and copy the line into `.env`.

Pings carry a title, what's needed and a tailnet link. They never contain commands, paths or tool input.

## Files

| Path | What |
|---|---|
| `~/.agent-hub/hub.db` | SQLite state (mode 600) |
| `migrations/` | schema, applied at startup |
| `src/approvals/` | state machine, "same action" rule, Codex approvable commands |
| `src/cloudcli/` | credentials (D3), REST and socket clients |
| `src/mcp.ts` | hub tools |
| `src/media.ts` | Range-capable media |
| `src/peaks.ts` | waveform peaks |
| `src/inbox.ts` | inbox reads for the UI |
| `src/chats.ts` | the chat list, a chat's view and history, and the composer's actions |
| `src/handoffs.ts` | switching agent inside a chat (summary, edit, linked session, switch back) |
| `src/live.ts` | the current run's live events, relayed to the browsers watching that chat |
| `src/threads.ts` | hub threads: starting, adopting a CloudCLI session, linked sessions, sending as the hub |
| `src/boards.ts` | boards, roles, cards, dependencies, card events, remembered decisions |
| `src/dispatcher.ts` | starts workers on Ready cards and decides what happens when their turn ends |
| `src/orchestrator.ts` | a board's orchestrator thread and the board context on its messages |
| `src/git.ts` | the branch and commit steps the hub does for Codex workers |
| `src/dot.ts` | Dot: its chat, context, reminders, quiet hours, morning check, the Dot screen's data |
| `src/usage.ts` | plan limits (Claude SDK, Codex session files) and token shares per board |
| `src/contract.ts` | API response types, shared with hub-ui |
| `src/keep-awake.ts` | the no-sleep setting |
| `src/service.ts` | launchd install |
| `src/http.ts` | API, guards, and serving the app |
| `test/e2e-server.ts` | the real HTTP server with a fake CloudCLI, for hub-ui's browser tests |
