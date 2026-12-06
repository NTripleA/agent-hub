#!/bin/sh
# Agent Hub watchdog (BUILD-PLAN.md section 18), for an always-on machine in your tailnet (a Pi).
#
# Every few minutes (cron) it asks the hub's /api/health over Tailscale. When the Mac stops answering
# (asleep, lid closed, off Tailscale) for THRESHOLD checks in a row, it sends one Telegram message; when
# it answers again, another. Quiet hours hold messages back; an outage still going when they end is
# reported then. It never prints the bot token, and passes it to curl on stdin (not on the command line).
#
# Config: ~/.config/agent-hub-watchdog/env (mode 600) with HUB_URL, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
# and optionally QUIET_START / QUIET_END (HH:MM), THRESHOLD (default 2). DRY_RUN=1 prints instead of sending.
set -u
CONF="${WATCHDOG_ENV:-$HOME/.config/agent-hub-watchdog/env}"
# shellcheck disable=SC1090
. "$CONF"
THRESHOLD="${THRESHOLD:-2}"
STATE_DIR="${WATCHDOG_STATE:-$HOME/.local/state/agent-hub-watchdog}"
mkdir -p "$STATE_DIR"
STATE="$STATE_DIR/state"
fails=0; down_since=0; alerted=0
# shellcheck disable=SC1090
[ -f "$STATE" ] && . "$STATE"
now=$(date +%s)

quiet() {
  [ -n "${QUIET_START:-}" ] && [ -n "${QUIET_END:-}" ] || return 1
  t=$(date +%H%M | sed 's/^0*//'); s=$(echo "$QUIET_START" | tr -d : | sed 's/^0*//'); e=$(echo "$QUIET_END" | tr -d : | sed 's/^0*//')
  t=${t:-0}; s=${s:-0}; e=${e:-0}
  if [ "$s" -lt "$e" ]; then [ "$t" -ge "$s" ] && [ "$t" -lt "$e" ]; else [ "$t" -ge "$s" ] || [ "$t" -lt "$e" ]; fi
}

send() {
  if [ "${DRY_RUN:-0}" = 1 ]; then echo "DRY_RUN would send: $1"; return 0; fi
  printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$TELEGRAM_BOT_TOKEN" |
    curl -sS --max-time 15 -o /dev/null -w '%{http_code}' -K - \
      --data-urlencode "chat_id=$TELEGRAM_CHAT_ID" --data-urlencode "text=$1" --data "disable_web_page_preview=true"
}

log() { echo "$(date '+%F %T') $1"; }

save() { printf 'fails=%s\ndown_since=%s\nalerted=%s\n' "$fails" "$down_since" "$alerted" > "$STATE"; }

if curl -fsS --max-time 10 -o /dev/null "$HUB_URL/api/health" 2>/dev/null; then
  if [ "$alerted" = 1 ]; then
    minutes=$(( (now - down_since) / 60 ))
    if quiet; then log "back after ${minutes} min (quiet hours: no message)"; else
      code=$(send "Agent Hub: your Mac is answering again (it was unreachable for about ${minutes} min).")
      log "back after ${minutes} min, told you (Telegram $code)"
    fi
  elif [ "$fails" -gt 0 ]; then
    log "back after $fails missed check(s), no message needed"
  fi
  fails=0; down_since=0; alerted=0
else
  fails=$((fails + 1))
  [ "$fails" = 1 ] && down_since=$now
  if [ "$fails" -ge "$THRESHOLD" ] && [ "$alerted" = 0 ]; then
    if quiet; then
      [ "$fails" = "$THRESHOLD" ] && log "unreachable (quiet hours: holding the message)"
    else
      since=$(date -d "@$down_since" '+%H:%M' 2>/dev/null || date -r "$down_since" '+%H:%M')
      code=$(send "Agent Hub: your Mac stopped answering at about ${since} (asleep, lid closed, or off Tailscale). Approvals and pings wait until it's back.")
      log "unreachable since $since, told you (Telegram $code)"
      alerted=1
    fi
  fi
fi
save
