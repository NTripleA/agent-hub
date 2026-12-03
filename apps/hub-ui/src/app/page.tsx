'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

/** Dot becomes the home screen in M5; until then the app opens on the inbox. */
export default function Home() {
  const router = useRouter();
  useEffect(() => router.replace('/inbox/'), [router]);
  return null;
}
