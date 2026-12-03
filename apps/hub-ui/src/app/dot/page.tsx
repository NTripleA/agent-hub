import type { Metadata } from 'next';

import { Placeholder } from '@/components/Placeholder';

export const metadata: Metadata = { title: 'Dot · Agent Hub' };

export default function Page() {
  return <Placeholder title="Dot" milestone="M5" what="Dot is your always-on assistant: what needs you, what’s running and what’s scheduled." />;
}
