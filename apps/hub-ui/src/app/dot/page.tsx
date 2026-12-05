import type { Metadata } from 'next';

import { DotScreen } from '@/components/dot/DotScreen';

export const metadata: Metadata = { title: 'Dot · Agent Hub' };

export default function DotPage() {
  return <DotScreen />;
}
