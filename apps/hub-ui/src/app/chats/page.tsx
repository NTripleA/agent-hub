import type { Metadata } from 'next';

import { Placeholder } from '@/components/Placeholder';

export const metadata: Metadata = { title: 'Chats · Agent Hub' };

export default function Page() {
  return <Placeholder title="Chats" milestone="M3" what="Chats lists every Claude Code and Codex conversation, grouped by folder." />;
}
