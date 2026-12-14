import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export function uniqueId(prefix, taken) {
  for (let attempt = 0; attempt < 32; attempt++) {
    const id = `${prefix}_${randomBytes(6).toString('base64url')}`;
    if (!taken(id)) return id;
  }
  throw new Error('Could not allocate a unique ID');
}

const failure = (code, message) => Object.assign(new Error(message), { code });

// Process-local routing, not authentication. Never expose an owner directory.
export class Owners {
  #entries = new Map();
  #timer;

  constructor(manager, { maxOwners = 128, idleMs = 30 * 60_000 } = {}) {
    this.manager = manager;
    this.maxOwners = maxOwners;
    this.idleMs = idleMs;
    this.#timer = setInterval(() => this.sweep(), Math.min(idleMs, 60_000));
    this.#timer.unref();
  }

  dispose() {
    clearInterval(this.#timer);
    this.#entries.clear();
  }

  open() {
    if (this.#entries.size >= this.maxOwners)
      throw failure('SSH_OWNER_LIMIT', 'Owner limit reached; close an unused owner before opening another');
    const id = uniqueId('own', (key) => this.#entries.has(key) || this.manager.closedSessions.has(key));
    this.manager.assertOwner(id);
    this.#entries.set(id, { calls: 0, lastUsed: performance.now() });
    return id;
  }

  #get(id) {
    const entry = this.#entries.get(id);
    if (!entry || entry.closing)
      throw failure('SSH_OWNER_INVALID', 'Missing, unknown or closed ownerId. Check the original ownerId; never replay uncertain commands automatically.');
    return entry;
  }

  async use(id, operation) {
    const entry = this.#get(id);
    entry.calls++;
    try {
      return await operation();
    } finally {
      entry.calls--;
      entry.lastUsed = performance.now();
    }
  }

  #busy(id, entry) {
    if (entry.calls || this.manager.reservations.has(id)) return true;
    for (const c of this.manager.connections.values()) {
      if (c.owner === id && (c.active || c.queue.length || c.connecting || c.reconnecting || c.closing)) return true;
    }
    return false;
  }

  async close(id) {
    const entry = this.#get(id);
    if (this.#busy(id, entry))
      throw failure('SSH_OWNER_BUSY', 'Owner has active or queued work; finish it before closing');
    for (const job of this.manager.jobs.values()) {
      if (job.owner === id)
        throw failure('SSH_OWNER_HAS_JOBS', 'Save needed output and release ended jobs with ssh_job_release before closing');
    }
    // Block new calls synchronously, before yielding to transport cleanup.
    entry.closing = true;
    await this.manager.disposeSession(id);
    this.#entries.delete(id);
    // The registry now rejects the retired ID. Do not accumulate tombstones.
    this.manager.closedSessions.delete(id);
    return { ownerId: id, closed: true };
  }

  sweep() {
    const now = performance.now();
    const retained = new Set([...this.manager.jobs.values()].map((job) => job.owner));
    for (const [id, entry] of this.#entries) {
      if (entry.closing || now - entry.lastUsed < this.idleMs || retained.has(id) || this.#busy(id, entry)) continue;
      void this.close(id).catch((error) => console.error('sshtk idle owner cleanup:', error.message));
    }
  }
}
