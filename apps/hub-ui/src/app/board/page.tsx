import type { Metadata } from 'next';

import { BoardScreen } from '@/components/board/BoardScreen';

export const metadata: Metadata = { title: 'Board · Agent Hub' };

export default function BoardPage() {
  return <BoardScreen />;
}
