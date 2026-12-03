import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="placeholder">
      <h1>Not here</h1>
      <p className="muted">There’s no page at this address.</p>
      <p><Link href="/inbox/">Go to the inbox</Link></p>
    </main>
  );
}
