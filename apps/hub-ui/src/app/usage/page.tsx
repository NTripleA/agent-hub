import type { Metadata } from 'next';

import { UsageScreen } from '@/components/usage/UsageScreen';

export const metadata: Metadata = { title: 'Usage · Agent Hub' };

export default function UsagePage() {
  return <UsageScreen />;
}
