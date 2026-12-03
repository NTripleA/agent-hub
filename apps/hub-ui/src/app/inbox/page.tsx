import type { Metadata } from 'next';

import { InboxScreen } from '@/components/inbox/InboxScreen';

export const metadata: Metadata = { title: 'Needs you · Agent Hub' };

export default function InboxPage() {
  return <InboxScreen />;
}
