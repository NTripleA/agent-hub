import { EventEmitter } from 'node:events';

import type { HubChange as WireChange } from './contract.js';

/** What changed, for `/api/events` subscribers (contract.ts). Payloads are ids only; clients refetch. */
export type HubChange = Exclude<WireChange, { type: 'hello' }>;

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
