# hub-helper

Agent Hub's local service. It owns the state CloudCLI doesn't have and talks to CloudCLI for everything else.
See `../../BUILD-PLAN.md` for the design.

As of M1 it does:

- the approval flow: live prompts, the timed interrupt, approve and continue the same session, one-time grants;
- Codex approvals: allowlisted commands only, run by the hub;
- the hub tool server (`/mcp`);
- media with HTTP `Range`;
- Telegram pings.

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
npm start                   # http://127.0.0.1:3100
```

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
  - Never use `tailscale funnel`.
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
| `src/http.ts` | API and guards |
