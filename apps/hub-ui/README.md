# hub-ui

Agent Hub's web app. A static Next.js export that hub-helper serves on its own origin (BUILD-PLAN.md section 1, "Hosting the UI").
It only talks to hub-helper, never to CloudCLI.

As of M5:

- **Inbox** (designs `Inbox`, `InboxPhone`): approvals with the exact input, reviews with an audio player (waveform, seeking by
  `Range`), questions. Approve, send back with feedback, snooze. Live updates over `/api/events`.
- **Phone layout** below 900 px: the selected item as a card, the rest under "Also waiting".
- **Settings** (M2 part): approval timeout, the no-sleep setting, a Telegram test ping, CloudCLI connection.
- **Chats** (design `Chats`, M3): sessions grouped by folder with search; a chat's history (text, thinking, tool calls with
  their output, approvals and handoffs as markers), live events of the running turn, Stop; the composer with attachments,
  token meter, clear context, schedule, the agent and model picker, and Tab to change modes; switching agent through a
  handoff summary you can edit. The open chat is in the URL (`/chats/?chat=<session id>`). Phone: the list, then one chat.
- **Settings**: also the folders Chats imports from.
- **Board** (design `Board`, M4): the orchestrator's chat on the left; Draft, Ready, Picked up, Needs you and Done with drag and
  drop (only the hub moves cards into Picked up); a card drawer to edit title, description, stages and dependencies, move it, open
  its worker's session, and see what happened; board settings (instructions, context files, decisions, agents and models by role,
  plan-limit policy, workers at once, upload scripts, archive). Phone: columns as tabs, the orchestrator full screen.
- **Dot** (design `Main`, M5): Dot's chat and "Dot's work" (needs you, working, reminders you can add or cancel, done today).
  Phone: the chat, with the work panel full screen.
- **Usage** (design `Usage`, M5): each plan's windows with reset times, API keys (not connected), and where it went this week or
  month.
- **Settings**: also Telegram on/off and detail level, Dot (folder, model, quiet hours, morning summary, watched boards), and Accounts.
- The phone tab bar: Dot, Chats, Board, Inbox, Settings (Usage is linked from Settings).

## Develop

```
npm install
npm run dev          # http://localhost:3000, /api proxied to hub-helper on :3100
```

For `next dev`, add `HUB_ALLOWED_ORIGINS=http://localhost:3000` to hub-helper's `.env` (the event socket connects to :3100 directly).

## Build and test

```
npm run build        # out/, which hub-helper serves
npm run typecheck
npm run test:e2e     # Playwright, against services/hub-helper/test/e2e-server.ts
```

The browser tests use the installed Google Chrome (`channel: 'chrome'`), so nothing is downloaded. They run against the real
hub-helper HTTP code with CloudCLI replaced by a recording fake, at desktop (1440×900) and phone (390×844, touch) sizes.

## Notes

- API types come from `services/hub-helper/src/contract.ts` (`@contract`), types only.
- Fonts are downloaded by `next/font` at build time and served from this origin: nothing loads from Google at runtime.
- `postcss.config.mjs` is deliberately empty, so CloudCLI's Tailwind config in the repo root isn't picked up.
