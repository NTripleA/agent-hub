/** "now", "5m", "2h", "3d": the inbox's age labels. */
export function age(isoTime: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(isoTime)) / 60_000));
  if (minutes < 1) {
    return 'now';
  }
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** "1:05" or "1:00:00" for media positions. */
export function clock(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

/** "12:04" left until a time, or null once it has passed. */
export function countdown(untilIso: string, now = Date.now()): string | null {
  const left = Math.floor((Date.parse(untilIso) - now) / 1000);
  return left > 0 ? clock(left) : null;
}

/** "8 PM", "Tue 9 AM": short local times for snooze labels. */
export function shortWhen(isoTime: string, now = new Date()): string {
  const when = new Date(isoTime);
  const sameDay = when.toDateString() === now.toDateString();
  const time = when.toLocaleTimeString([], { hour: 'numeric', minute: when.getMinutes() ? '2-digit' : undefined });
  return sameDay ? time : `${when.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

export type SnoozeChoice = { label: string; until: Date };

/** In an hour; this evening at 8 (if it's still before 7); tomorrow at 9. */
export function snoozeChoices(now = new Date()): SnoozeChoice[] {
  const choices: SnoozeChoice[] = [{ label: '1 hour', until: new Date(now.getTime() + 3_600_000) }];
  if (now.getHours() < 19) {
    const evening = new Date(now);
    evening.setHours(20, 0, 0, 0);
    choices.push({ label: 'Tonight 8 PM', until: evening });
  }
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  choices.push({ label: 'Tomorrow 9 AM', until: tomorrow });
  return choices;
}
