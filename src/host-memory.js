import { Worker } from 'node:worker_threads';
import { notesDirectory } from './config.js';

// Only the worker touches SQLite. Waiting on another process's write lock must
// not stall SSH channels or the stdio transport. Never replay a failed write.
export class HostMemory {
  #worker;
  #pending = new Map();
  #next = 0;
  #closed = false;

  constructor(config) {
    this.dir = notesDirectory(config);
    this.configPath = config.sshConfigPath;
  }

  #start() {
    const worker = new Worker(new URL('./notes-worker.js', import.meta.url), {
      workerData: { dir: this.dir, configPath: this.configPath },
      execArgv: ['--disable-warning=ExperimentalWarning'], // node:sqlite on Node 22/24; worker only
    });
    const fail = () => {
      if (worker !== this.#worker) return;
      this.#worker = undefined;
      for (const { reject } of this.#pending.values()) {
        reject(Object.assign(new Error('Host memory worker stopped; check current notes before retrying'),
          { code: 'HOST_NOTES_UNAVAILABLE' }));
      }
      this.#pending.clear();
    };
    worker.on('error', fail);
    worker.on('exit', fail);
    worker.on('message', ({ id, result, error }) => {
      const p = this.#pending.get(id);
      if (!p) return;
      this.#pending.delete(id);
      if (error) p.reject(Object.assign(new Error(error.message), error));
      else p.resolve(result);
    });
    this.#worker = worker;
  }

  async #request(data) {
    if (this.#closed) throw new Error('Host memory closed');
    if (!this.#worker) this.#start();
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#worker.postMessage({ id, ...data });
      this.#pending.set(id, { resolve, reject });
    });
  }

  async list(view) {
    if (!this.dir) return { ...view, hostMemoryDisabled: true };
    try {
      return { ...view, ...await this.#request({ hosts: view.hosts }) };
    } catch (error) {
      // Preserve access to jobs and connection state even after a storage failure.
      return { ...view, hostNotesError: error.code ?? 'HOST_NOTES_UNAVAILABLE' };
    }
  }

  async update(host, note, expectedRevision) {
    if (!this.dir) throw Object.assign(new Error('Host memory disabled'), { code: 'HOST_NOTES_DISABLED' });
    return this.#request({ host, note, expectedRevision });
  }

  async close() {
    this.#closed = true;
    if (!this.#worker) return;
    const worker = this.#worker;
    // A FIFO close message drains accepted transactions before shutdown.
    await new Promise((resolve) => {
      worker.once('exit', resolve);
      worker.postMessage({ close: true });
    });
  }
}
