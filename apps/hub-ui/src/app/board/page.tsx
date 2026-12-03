import type { Metadata } from 'next';

import { Placeholder } from '@/components/Placeholder';

export const metadata: Metadata = { title: 'Board · Agent Hub' };

export default function Page() {
  return <Placeholder title="Board" milestone="M4" what="The board is where the orchestrator plans cards and dispatches workers." />;
}
