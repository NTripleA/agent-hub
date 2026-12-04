import type { Metadata } from 'next';

import { ChatsScreen } from '@/components/chats/ChatsScreen';

export const metadata: Metadata = { title: 'Chats · Agent Hub' };

export default function ChatsPage() {
  return <ChatsScreen />;
}
