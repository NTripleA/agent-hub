import { EventEmitter } from 'node:events';

/** What changed, for `/api/events` subscribers. Payloads are ids only; clients refetch. */
export type HubChange =
  | { type: 'approval.changed'; id: string; status: string }
  | { type: 'inbox.changed'; id: string; openCount: number }
  | { type: 'card.changed'; id: string }
  | { type: 'thread.changed'; id: string };

/** In-process broadcast of hub state changes. */
export class HubEvents extends EventEmitter {
  publish(change: HubChange): void {
    this.emit('change', change);
  }

  onChange(listener: (change: HubChange) => void): () => void {
    this.on('change', listener);
    return () => this.off('change', listener);
  }
}
