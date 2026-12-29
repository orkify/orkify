import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { STICKY_FIRST_DATA_TIMEOUT, STICKY_MAX_PINNED, STICKY_MAX_SESSIONS } from '../constants.js';

/** Set a value and drop the entry that was not used for the longest time if there are too many. */
function setRecent<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value as K);
}

/**
 * Remembers which worker a session belongs to. Sessions reported by a worker and
 * ids that only a client has sent are kept apart, so that no number of made-up
 * ids can push out a real session. Both lists are limited.
 */
export class StickySessions<W> {
  private sessions = new Map<string, W>();
  /** Key is a hash: ids from clients can be long. */
  private pinned = new Map<string, W>();

  constructor(
    private maxSessions = STICKY_MAX_SESSIONS,
    private maxPinned = STICKY_MAX_PINNED
  ) {}

  /** A worker has created this session. */
  add(sessionId: string, worker: W): void {
    setRecent(this.sessions, sessionId, worker, this.maxSessions);
  }

  /** A worker has closed this session. */
  delete(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** The worker is gone. */
  deleteWorker(worker: W): void {
    for (const map of [this.sessions, this.pinned]) {
      for (const [key, value] of map) {
        if (value === worker) map.delete(key);
      }
    }
  }

  /** The worker for a session id; an unknown id always maps to the same active worker. */
  route(sessionId: string, activeWorkers: W[]): W {
    const known = this.sessions.get(sessionId);
    if (known !== undefined && activeWorkers.includes(known)) {
      setRecent(this.sessions, sessionId, known, this.maxSessions);
      return known;
    }

    const hash = createHash('sha256').update(sessionId).digest('hex');
    const pinned = this.pinned.get(hash);
    const worker =
      pinned !== undefined && activeWorkers.includes(pinned)
        ? pinned
        : activeWorkers[parseInt(hash.substring(0, 8), 16) % activeWorkers.length];
    setRecent(this.pinned, hash, worker, this.maxPinned);
    return worker;
  }

  get size(): number {
    return this.sessions.size + this.pinned.size;
  }
}

/**
 * TCP server that passes each connection on together with its first data, which is
 * needed to choose a worker. `onFirstData` has to hand over the socket, or
 * resume and end it.
 *
 * Nothing after the first data is read: it would be lost, because the worker only
 * gets what is still in the kernel when the socket arrives there. `pause()` is too
 * late for that, Node.js goes on reading into the buffer of the stream. But with a
 * `highWaterMark` of 0 and no 'data' listener, it stops reading after each chunk,
 * and starts again only when more is asked for.
 */
export function createStickyServer(
  onFirstData: (socket: Socket, data: Buffer) => void,
  timeout = STICKY_FIRST_DATA_TIMEOUT
): Server {
  return createServer({ highWaterMark: 0 }, (socket) => {
    // Clients can disconnect at any time; the socket closes itself after an error
    socket.on('error', () => {});
    // Node.js clears this timeout when the socket is handed to a worker
    socket.setTimeout(timeout, () => socket.destroy());
    socket.on('readable', function onReadable() {
      const data = socket.read() as Buffer | null;
      if (!data) return; // The client has closed the connection
      socket.off('readable', onReadable);
      onFirstData(socket, data);
    });
  });
}

/**
 * First data in the form that is sent to a worker. Workers pass it to `Buffer.from()`,
 * as in @socket.io/sticky, which takes both forms. It stays a string as in that package
 * whenever possible, but a string would damage binary data, e.g. of an upload.
 */
export function encodeFirstData(data: Buffer): Buffer | string {
  return isUtf8(data) ? data.toString() : data;
}
