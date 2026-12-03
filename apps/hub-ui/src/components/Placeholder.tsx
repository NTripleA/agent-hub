import Link from 'next/link';

/** Screens from the designs that later milestones build. */
export function Placeholder({ title, milestone, what }: { title: string; milestone: string; what: string }) {
  return (
    <main className="placeholder">
      <h1>{title}</h1>
      <p className="muted">{what} It arrives in {milestone}.</p>
      <p><Link href="/inbox/">Go to the inbox</Link></p>
    </main>
  );
}
