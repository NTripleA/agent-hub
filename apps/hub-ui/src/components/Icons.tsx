/** Icons from the design files (kept privately). Decorative: always aria-hidden. */
const line = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.6 } as const;

export const Icon = {
  Logo: () => (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
      <circle cx="12" cy="12" r="7" /><circle cx="12" cy="12" r="2.5" fill="currentColor" />
    </svg>
  ),
  Dot: () => (
    <svg width="20" height="20" viewBox="0 0 24 24" {...line} aria-hidden="true"><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3" /></svg>
  ),
  Chats: () => <svg width="20" height="20" viewBox="0 0 24 24" {...line} aria-hidden="true"><path d="M5 6h14v9H9l-4 4z" /></svg>,
  Board: () => (
    <svg width="20" height="20" viewBox="0 0 24 24" {...line} aria-hidden="true">
      <rect x="4" y="5" width="4" height="14" rx="1" /><rect x="10" y="5" width="4" height="9" rx="1" /><rect x="16" y="5" width="4" height="11" rx="1" />
    </svg>
  ),
  Inbox: () => (
    <svg width="20" height="20" viewBox="0 0 24 24" {...line} aria-hidden="true"><path d="M4 13l2-7h12l2 7v5H4z" /><path d="M4 13h5l1 2h4l1-2h5" /></svg>
  ),
  Usage: () => <svg width="20" height="20" viewBox="0 0 24 24" {...line} aria-hidden="true"><path d="M5 19v-7M12 19V5M19 19v-10" /></svg>,
  Settings: () => (
    <svg width="20" height="20" viewBox="0 0 24 24" {...line} aria-hidden="true">
      <path d="M4 7h16M4 17h16" /><circle cx="9" cy="7" r="2.2" fill="#0E0F11" /><circle cx="15" cy="17" r="2.2" fill="#0E0F11" />
    </svg>
  ),
  Play: () => <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z" /></svg>,
  Pause: () => (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" />
    </svg>
  ),
  Chevron: () => <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#9BA1AA" strokeWidth="2" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>,
  Back: () => <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>,
};
