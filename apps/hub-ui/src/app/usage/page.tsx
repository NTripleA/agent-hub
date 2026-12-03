import type { Metadata } from 'next';

import { Placeholder } from '@/components/Placeholder';

export const metadata: Metadata = { title: 'Usage · Agent Hub' };

export default function Page() {
  return <Placeholder title="Usage" milestone="M5" what="Usage shows plan limits and what each board spent." />;
}
