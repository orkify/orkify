import type { DeployStatus } from '../types/index.js';
import type { TelemetryBatch } from './payload-limits.js';
import { TELEMETRY_MAX_BATCH_SIZE, TELEMETRY_MAX_PAYLOAD_BYTES } from '../constants.js';

/** Everything of a payload that can be the reason why the server does not accept it. */
export interface SuspectItems extends TelemetryBatch {
  deployStatus: DeployStatus[];
}

type Kind = keyof SuspectItems;

/** Items of one kind that are sent on their own. */
interface Suspect {
  kind: Kind;
  items: unknown[];
  bytes: number;
  /** Is, or was part of, a batch the server refused although it accepted others. */
  refused: boolean;
  /** Failed sends of a single item. */
  attempts: number;
  retryAt: number;
}

/** In the order in which they are sent. */
const KINDS: Kind[] = ['events', 'alerts', 'deployStatus', 'metrics', 'errors', 'logs'];
const MAX_ITEMS = TELEMETRY_MAX_BATCH_SIZE * 2;
/** Leaves room for the other fields of a payload. */
const MAX_BYTES = TELEMETRY_MAX_PAYLOAD_BYTES - 16 * 1024;
const MAX_ATTEMPTS = 3;
const RETRY_DELAY = 30_000;

/**
 * Items of payloads the server did not accept. They are sent again per kind, apart
 * from new telemetry, and a batch that is refused again is split in halves until
 * the item that causes it is alone. Only that one is given up.
 */
export class SuspectBatches {
  private batches: Suspect[] = [];

  get size(): number {
    return this.batches.reduce((sum, { items }) => sum + items.length, 0);
  }

  /** Returns how many of the oldest items had to be dropped to stay within the limit. */
  add(items: Partial<SuspectItems>): number {
    let dropped = 0;
    for (const kind of KINDS) {
      const added: unknown[] = items[kind] ?? [];
      if (added.length === 0) continue;
      if (kind === 'deployStatus') {
        this.addStatuses(added as DeployStatus[]);
      } else {
        this.append(kind, added);
      }
      dropped += this.cap(kind, MAX_ITEMS);
    }
    return dropped;
  }

  /** Whether one of these items is known to be refused. New ones should not share a payload with others then. */
  isRefused(kind: Kind): boolean {
    return this.batches.some((batch) => batch.kind === kind && batch.refused);
  }

  /** Remove and return the batch to send next. */
  take(now: number): Suspect | undefined {
    const due = this.batches.filter((batch) => batch.retryAt <= now);
    const [next] = due.sort(
      (a, b) =>
        Number(a.refused) - Number(b.refused) || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind)
    );
    if (next) this.batches.splice(this.batches.indexOf(next), 1);
    return next;
  }

  /** The batch was not judged by the server. */
  putBack(batch: Suspect): void {
    this.batches.unshift(batch);
  }

  /**
   * The server refused the batch while it accepts others. `final` means that sending
   * it again cannot help. Returns the number of items that are given up.
   */
  refuse(batch: Suspect, final: boolean, now: number): number {
    if (batch.items.length > 1) {
      const middle = Math.ceil(batch.items.length / 2);
      for (const items of [batch.items.slice(0, middle), batch.items.slice(middle)]) {
        this.batches.push({ ...batch, items, refused: true });
      }
      return 0;
    }
    const attempts = batch.attempts + 1;
    if (final || attempts >= MAX_ATTEMPTS) return 1;
    const retryAt = now + RETRY_DELAY * attempts;
    this.batches.push({ ...batch, refused: true, attempts, retryAt });
    return 0;
  }

  /** One per batch, as a payload has room for one. Only the latest of each target matters. */
  private addStatuses(statuses: DeployStatus[]): void {
    for (const status of statuses) {
      const isSame = ({ kind, items }: Suspect) =>
        kind === 'deployStatus' && (items[0] as DeployStatus).targetId === status.targetId;
      this.batches = this.batches.filter((batch) => !isSame(batch));
      const bytes = Buffer.byteLength(JSON.stringify(status));
      const fresh = { refused: false, attempts: 0, retryAt: 0 };
      this.batches.push({ kind: 'deployStatus', items: [status], bytes, ...fresh });
    }
  }

  private append(kind: Kind, items: unknown[]): void {
    const bytes = Buffer.byteLength(JSON.stringify(items));
    const open = this.batches.find(
      (batch) =>
        batch.kind === kind &&
        !batch.refused &&
        batch.bytes + bytes <= MAX_BYTES &&
        batch.items.length + items.length <= MAX_ITEMS
    );
    if (open) {
      open.items = [...open.items, ...items];
      open.bytes += bytes;
    } else {
      this.batches.push({ kind, items, bytes, refused: false, attempts: 0, retryAt: 0 });
    }
  }

  private cap(kind: Kind, max: number): number {
    const batches = this.batches.filter((batch) => batch.kind === kind);
    let excess = batches.reduce((sum, { items }) => sum + items.length, 0) - max;
    const dropped = Math.max(0, excess);
    for (const batch of batches) {
      if (excess <= 0) break;
      const kept = batch.items.slice(excess);
      excess -= batch.items.length - kept.length;
      batch.items = kept;
    }
    this.batches = this.batches.filter((batch) => batch.items.length > 0);
    return dropped;
  }
}
