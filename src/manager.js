import { spawn } from 'node:child_process';
import {
  mkdtempSync,
  chmodSync,
  openSync,
  closeSync,
  writeSync,
  readSync,
  readFileSync,
  existsSync,
  globSync,
  rmSync,
  constants,
} from 'node:fs';
import { performance } from 'node:perf_hooks';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const id = (prefix) => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
export function integer(value, fallback, min, max, name) {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < min || n > max)
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return n;
}
function text(value, name, pattern) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 4096 ||
    value.includes('\0') ||
    (pattern && !pattern.test(value))
  )
    throw new Error(`Invalid ${name}`);
  return value;
}
export const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
export function remoteCommand(args) {
  text(args.command, 'command');
  let pre = '';
  if (args.cwd !== undefined) text(args.cwd, 'cwd');
  if (args.env !== undefined) {
    if (!args.env || typeof args.env !== 'object' || Array.isArray(args.env))
      throw new Error('env must be an object');
    for (const [key, value] of Object.entries(args.env))
      pre += `export ${text(key, 'environment key', /^[A-Za-z_][A-Za-z0-9_]*$/)}=${quote(typeof value === 'string' && !value.includes('\0') ? value : text(null, 'environment value'))}; `;
  }
  // Run the user's program as a fresh shell, so comments/exit cannot swallow the wrapper.
  return args.cwd !== undefined
    ? `cd -- ${quote(args.cwd)} && { ${pre}exec sh -c ${quote(args.command)}; }`
    : `${pre}exec sh -c ${quote(args.command)}`;
}
export function discoverAliases(path = join(homedir(), '.ssh/config'), seen = new Set()) {
  path = resolve(path);
  if (seen.has(path) || seen.size >= 64 || !existsSync(path)) return [];
  seen.add(path);
  const aliases = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.trim().match(/^(Host|Include)\s+(.+)$/i);
    if (!m) continue;
    const words = m[2].replace(/\s+#.*$/, '').split(/\s+/);
    if (m[1].toLowerCase() === 'host')
      aliases.push(...words.filter((w) => /^[A-Za-z0-9_.-]+$/.test(w) && !w.startsWith('-')));
    else
      for (const word of words) {
        const expanded = word.startsWith('~/')
          ? join(homedir(), word.slice(2))
          : resolve(join(homedir(), '.ssh'), word);
        try {
          for (const file of globSync(expanded)) aliases.push(...discoverAliases(file, seen));
        } catch {
          /* discovery is best effort */
        }
      }
  }
  return [...new Set(aliases)];
}
function launch(executable, args) {
  const child = spawn(executable, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, SSH_ASKPASS_REQUIRE: 'never' },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-8192);
  });
  child.done = new Promise((resolveDone) => {
    child.on('error', (error) => resolveDone({ code: null, error: error.message, stderr }));
    child.on('close', (code, signal) => resolveDone({ code, signal, stderr }));
  });
  return child;
}
async function run(executable, args, timeout = 5000) {
  const child = launch(executable, args);
  child.stdout.resume();
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
  try {
    return await child.done;
  } finally {
    clearTimeout(timer);
  }
}
function wait(ms, signal) {
  signal?.throwIfAborted();
  return new Promise((res, rej) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      res();
    };
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      rej(signal.reason ?? new Error('Aborted'));
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

// Release the timer and its abort listener as soon as the channel closes.
async function waitForJob(job, ms, signal) {
  const stop = new AbortController();
  const timeoutSignal = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
  try {
    await Promise.race([job.done, wait(ms, timeoutSignal)]);
  } finally {
    stop.abort();
  }
}

// Keep a valid UTF-8 sequence together. Incomplete suffixes remain unread until
// the next page/chunk; malformed bytes are decoded with an explicit warning.
export function utf8PrefixLength(buf, final = false) {
  if (final || !buf.length) return buf.length;
  let start = buf.length - 1;
  while (start >= 0 && (buf[start] & 0xc0) === 0x80 && buf.length - start <= 4) start--;
  if (start < 0) return buf.length; // invalid continuation-only bytes
  const lead = buf[start];
  const expected =
    lead >= 0xc2 && lead <= 0xdf
      ? 2
      : lead >= 0xe0 && lead <= 0xef
        ? 3
        : lead >= 0xf0 && lead <= 0xf4
          ? 4
          : 1;
  return expected > buf.length - start ? start : buf.length;
}

export class SshManager {
  constructor(config = {}) {
    this.config = config;
    this.ssh = config.sshExecutable ?? '/usr/bin/ssh';
    this.root = mkdtempSync(join(tmpdir(), 'sshtk-'));
    chmodSync(this.root, 0o700);
    this.connections = new Map();
    this.jobs = new Map();
    this.closedSessions = new Set();
    this.closed = false;
    this.reservations = new Map();
    this.maxConnections = integer(config.maxConnections, 16, 1, 128, 'maxConnections');
    this.maxChannels = integer(config.maxChannelsPerConnection, 4, 1, 64, 'maxChannelsPerConnection');
    this.maxJobs = integer(config.maxJobsPerSession, 128, 1, 4096, 'maxJobsPerSession');
    this.logCap = integer(
      config.maxLogBytesPerStream,
      16 * 1024 * 1024,
      1024,
      1024 * 1024 * 1024,
      'maxLogBytesPerStream',
    );
    this.connectSeconds = integer(config.connectTimeoutSeconds, 30, 1, 300, 'connectTimeoutSeconds');
  }
  assertOwner(owner) {
    if (!owner || this.closed || this.disposing || this.closedSessions.has(owner))
      throw new Error('MCP session is closed');
  }
  target({ host }) {
    if (!this.config.allowed?.has(host)) throw new Error('SSH alias not allowed by this MCP server');
    if (!discoverAliases(this.config.sshConfigPath).includes(host))
      throw new Error('SSH alias no longer configured');
    return { host, destination: host };
  }
  base(c) {
    return [
      ...(this.config.sshConfigPath ? ['-F', this.config.sshConfigPath] : []),
      '-S',
      c.socket,
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ForwardAgent=no',
      '-o',
      'ClearAllForwardings=yes',
      '-o',
      'PermitLocalCommand=no',
      '-o',
      'RequestTTY=no',
      '-o',
      `ConnectTimeout=${this.connectSeconds}`,
      '-o',
      'ConnectionAttempts=1',
      '-o',
      'ServerAliveInterval=20',
      '-o',
      'ServerAliveCountMax=3',
    ];
  }
  view(c) {
    return {
      connectionId: c.id,
      ownerSessionId: c.owner,
      host: c.target.host,
      status: c.status,
      generation: c.generation,
      activeJobs: c.active,
      channelLimit: this.maxChannels,
      queuedJobs: c.queue.length,
      availableChannels:
        c.status === 'ready' && !c.closing && !c.reconnecting
          ? Math.max(0, this.maxChannels - c.active - c.queue.length)
          : 0,
      createdAt: c.createdAt,
    };
  }
  owned(owner, connectionId) {
    this.assertOwner(owner);
    const c = this.connections.get(connectionId);
    if (!c || c.owner !== owner || c.status === 'closed')
      throw new Error('Connection not found in this Session');
    return c;
  }
  async connect(owner, args, signal) {
    this.assertOwner(owner);
    signal?.throwIfAborted();
    const started = performance.now();
    let c;
    if ((args.host !== undefined) === (args.connectionId !== undefined))
      throw new Error('Specify exactly one of host and connectionId');
    if (args.connectionId !== undefined) {
      c = this.owned(owner, args.connectionId);
    } else {
      const target = this.target(args);
      const key = JSON.stringify(target);
      c = [...this.connections.values()].find(
        (v) => v.owner === owner && v.key === key && v.status !== 'closed',
      );
      if (!c) {
        if ([...this.connections.values()].filter((v) => v.status !== 'closed').length >= this.maxConnections)
          throw new Error('Connection pool full; disconnect an idle connection');
        c = {
          id: id('conn'),
          owner,
          key,
          target,
          status: 'disconnected',
          generation: 0,
          active: 0,
          queue: [],
          createdAt: new Date().toISOString(),
        };
        c.socket = join(this.root, c.id);
        this.connections.set(c.id, c);
      }
    }
    if (c.closing || c.reconnecting) throw new Error('Connection is closing or reconnecting');
    const previousGeneration = c.status === 'ready' ? c.generation : null;
    if (!c.connecting) {
      c.connecting = this.ensureReady(c).finally(() => {
        c.connecting = null;
      });
    }
    await c.connecting;
    this.assertOwner(owner);
    signal?.throwIfAborted();
    return { c, reused: previousGeneration === c.generation, connectionMs: performance.now() - started };
  }
  async reconnect(owner, connectionId, signal) {
    const c = this.owned(owner, connectionId);
    signal?.throwIfAborted();
    this.target(c.target); // Validate the current alias before touching an existing master.
    if (c.active || c.queue.length || c.connecting || c.closing || c.reconnecting) {
      throw new Error('Connection busy; finish or cancel pending work before reconnecting');
    }
    c.reconnecting = true;
    try {
      if (c.master) {
        c.master.kill('SIGTERM');
        await c.master.done;
      }
      this.assertOwner(owner);
      c.status = 'disconnected';
    } finally {
      c.reconnecting = false;
    }
    await this.connect(owner, { connectionId }, signal);
    return { ...this.view(c), reused: false };
  }
  async ensureReady(c) {
    if (
      c.status === 'ready' &&
      (await run(this.ssh, [...this.base(c), '-O', 'check', c.target.destination])).code === 0
    )
      return;
    if (c.active || c.queue.length)
      throw new Error('Connection lost with pending jobs; inspect their outcomes before reconnecting');
    this.target(c.target);
    if (c.master) {
      c.master.kill('SIGTERM');
      await c.master.done;
    }
    if (existsSync(c.socket)) {
      if (dirname(resolve(c.socket)) !== resolve(this.root)) throw new Error('Unsafe socket cleanup');
      rmSync(c.socket);
    }
    if (this.closed || this.closedSessions.has(c.owner) || c.closing) throw new Error('Connection disposed');
    c.status = 'connecting';
    c.generation++;
    const master = launch(this.ssh, [
      ...this.base(c),
      '-o',
      'ControlMaster=yes',
      '-o',
      'ControlPersist=no',
      '-N',
      c.target.destination,
    ]);
    c.master = master;
    master.stdout.resume();
    let exited;
    master.done.then((outcome) => {
      exited = outcome;
      if (c.master === master && c.status !== 'closed') {
        c.status = 'broken';
        for (const ticket of c.queue) ticket.wake?.();
      }
    });
    try {
      const deadline = performance.now() + this.connectSeconds * 1000 + 2000;
      while (
        !exited &&
        performance.now() < deadline &&
        !this.closed &&
        !c.closing &&
        !this.closedSessions.has(c.owner)
      ) {
        if (
          existsSync(c.socket) &&
          (await run(this.ssh, [...this.base(c), '-O', 'check', c.target.destination], 1000)).code === 0
        ) {
          if (exited || c.closing || this.closed) break;
          c.status = 'ready';
          return;
        }
        await wait(50);
      }
      throw new Error(`SSH connection failed: ${exited?.error ?? exited?.stderr ?? 'timeout or disposal'}`);
    } catch (error) {
      master.kill('SIGKILL');
      await master.done;
      c.status = 'broken';
      throw error;
    }
  }
  quota(owner) {
    const jobs = [...this.jobs.values()].filter((j) => j.owner === owner);
    const reserved = this.reservations.get(owner) ?? 0;
    const remaining = Math.max(0, this.maxJobs - jobs.length - reserved);
    const low = remaining < this.maxJobs * 0.2;
    return {
      limit: this.maxJobs,
      used: jobs.length,
      reserved,
      remaining,
      low,
      warning: low ? 'Low job quota: save needed output, then use ssh_job_release on finished jobs.' : null,
      running: jobs.filter((j) => j.status === 'running').length,
      completed: jobs.filter((j) => j.status === 'completed').length,
      unknown: jobs.filter((j) => j.status === 'unknown').length,
      releasable: jobs.filter((j) => j.status !== 'running' && !j.readers && !j.foregroundPending).length,
      retainedLogBytes: jobs.reduce((n, j) => n + j.stdoutBytes + j.stderrBytes, 0),
    };
  }
  reserveJob(owner) {
    this.assertOwner(owner);
    const quota = this.quota(owner);
    if (!quota.remaining) {
      const error = new Error(
        `Job history limit reached. No remote command dispatched. Use ssh_job_release with explicit discard confirmation to release ended jobs. Quota: ${JSON.stringify(quota)}`,
      );
      error.code = 'SSH_JOB_HISTORY_LIMIT';
      error.quota = quota;
      error.executionMayHaveStarted = false;
      error.retrySafe = true;
      throw error;
    }
    this.reservations.set(owner, quota.reserved + 1);
  }
  unreserveJob(owner) {
    const remaining = (this.reservations.get(owner) ?? 1) - 1;
    if (remaining > 0) this.reservations.set(owner, remaining);
    else this.reservations.delete(owner);
  }
  releaseJobs(owner, args) {
    this.assertOwner(owner);
    if (args.confirmDiscard !== true)
      throw new Error(
        'confirmDiscard=true required: local task records, logs and export snapshots will be permanently deleted; save needed output first',
      );
    if (
      !Array.isArray(args.jobIds) ||
      !args.jobIds.length ||
      args.jobIds.length > 128 ||
      args.jobIds.some((x) => typeof x !== 'string')
    )
      throw new Error('jobIds must contain 1–128 task IDs');
    const jobs = [...new Set(args.jobIds)].map((key) => this.ownedJob(owner, key));
    // Validate the entire batch before deleting anything. No await between
    // validation and cleanup: concurrent tool calls cannot race FD ownership.
    for (const j of jobs)
      if (j.status === 'running' || j.readers || j.foregroundPending)
        throw new Error(`Job ${j.id} is running or being collected; release refused`);
    const released = [];
    for (const j of jobs) {
      this.cleanupJob(j);
      released.push(j.id);
    }
    return { released, quota: this.quota(owner), remoteSignalsSent: false, connectionClosed: false };
  }
  cleanupJob(j) {
    for (const stream of ['stdout', 'stderr']) {
      if (j[`${stream}Fd`] !== undefined) {
        closeSync(j[`${stream}Fd`]);
        j[`${stream}Fd`] = undefined;
      }
      for (const suffix of [stream, `export.${stream}`]) {
        const file = resolve(this.root, `${j.id}.${suffix}`);
        if (dirname(file) !== resolve(this.root)) throw new Error('Unsafe job cleanup');
        rmSync(file, { force: true });
      }
    }
    this.jobs.delete(j.id);
  }
  list(owner) {
    this.assertOwner(owner);
    return {
      quota: this.quota(owner),
      hosts: discoverAliases(this.config.sshConfigPath).filter((host) => this.config.allowed?.has(host)),
      allowDynamicHosts: false,
      connections: [...this.connections.values()]
        .filter((c) => c.owner === owner && c.status !== 'closed')
        .map((c) => this.view(c)),
      jobs: [...this.jobs.values()]
        .filter((j) => j.owner === owner)
        .map((j) => ({
          jobId: j.id,
          connectionId: j.c.id,
          generation: j.generation,
          status: j.status,
          retainedBytes: { stdout: j.stdoutBytes, stderr: j.stderrBytes },
          lastDeliveredCursor: { ...j.delivered },
          hasUnreadOutput: j.delivered.stdout < j.stdoutBytes || j.delivered.stderr < j.stderrBytes,
          logLimitReached: j.stdoutDropped > 0 || j.stderrDropped > 0,
        })),
    };
  }
  async disconnect(owner, connectionId, force = false) {
    const c = this.owned(owner, connectionId);
    if (c.reconnecting || c.closing) throw new Error('Connection is closing or reconnecting');
    if ((c.active || c.queue.length) && !force)
      throw new Error('Connection has active jobs; cancel them first or use force');
    c.closing = true;
    for (const ticket of c.queue) ticket.wake?.();
    for (const j of this.jobs.values())
      if (j.c === c && j.status === 'running') this.stopJob(j, 'connection closed');
    await c.connecting?.catch(() => {});
    if (c.master) {
      c.master.kill('SIGTERM');
      await c.master.done;
    }
    await Promise.all([...this.jobs.values()].filter((j) => j.c === c).map((j) => j.done));
    c.status = 'closed';
    return this.view(c);
  }
  async exec(owner, args, signal) {
    const command = remoteCommand(args);
    const waitMs = integer(args.waitMs, 10000, 0, 30000, 'waitMs');
    const queueTimeoutMs = integer(args.queueTimeoutMs, 0, 0, 30000, 'queueTimeoutMs');
    const timeoutMs = integer(args.timeoutMs, 0, 0, 86400000, 'timeoutMs');
    const limit = integer(args.outputLimitBytes, 32768, 256, 262144, 'outputLimitBytes');
    this.reserveJob(owner);
    const reservation = { active: true };
    try {
      return await this.execReserved(
        owner,
        args,
        signal,
        command,
        waitMs,
        timeoutMs,
        queueTimeoutMs,
        limit,
        reservation,
      );
    } catch (error) {
      if (reservation.active) {
        this.unreserveJob(owner);
        if (error.code === 'SSH_CHANNEL_BUSY' || error.code === 'SSH_QUEUE_TIMEOUT')
          error.quota = this.quota(owner);
      }
      throw error;
    }
  }
  async execReserved(owner, args, signal, command, waitMs, timeoutMs, queueTimeoutMs, limit, reservation) {
    const requestedAt = performance.now();
    const { c, reused, connectionMs } = await this.connect(owner, args, signal);
    const queueAt = performance.now();
    // FIFO admission. Never yield between winning a slot and incrementing c.active.
    if (c.active >= this.maxChannels || c.queue.length) {
      const ticket = { wake: null };
      const deadline = queueAt + queueTimeoutMs;
      c.queue.push(ticket);
      try {
        while (true) {
          this.assertOwner(owner);
          signal?.throwIfAborted();
          if (c.closing || c.status !== 'ready') throw new Error('Connection no longer ready');
          const remaining = deadline - performance.now();
          if (remaining <= 0) {
            const reason = queueTimeoutMs ? 'Channel queue timed out' : 'All SSH channels are busy';
            throw Object.assign(new Error(`${reason}; no command dispatched`), {
              code: queueTimeoutMs ? 'SSH_QUEUE_TIMEOUT' : 'SSH_CHANNEL_BUSY',
              connectionId: c.id,
              queueTimeoutMs,
              executionMayHaveStarted: false,
              retrySafe: true,
            });
          }
          if (c.queue[0] === ticket && c.active < this.maxChannels) break;
          await new Promise((resolve) => {
            const wake = () => {
              clearTimeout(timer);
              signal?.removeEventListener('abort', wake);
              ticket.wake = null;
              resolve();
            };
            const timer = setTimeout(wake, Math.ceil(remaining));
            ticket.wake = wake;
            signal?.addEventListener('abort', wake, { once: true });
          });
        }
      } finally {
        c.queue.splice(c.queue.indexOf(ticket), 1);
        if (c.active < this.maxChannels) c.queue[0]?.wake?.();
      }
    }
    signal?.throwIfAborted();
    this.assertOwner(owner);
    if (c.status !== 'ready' || c.closing) throw new Error('Connection is not ready');
    // Reservation remains counted through connection/queue waits and converts
    // synchronously into a retained job below.
    if (this.quota(owner).used >= this.maxJobs) throw new Error('Job reservation invariant violated');
    const j = {
      id: id('sshjob'),
      owner,
      c,
      generation: c.generation,
      status: 'running',
      started: performance.now(),
      requestedAt,
      connectionMs,
      channelQueueMs: performance.now() - queueAt,
      reused,
      delivered: { stdout: 0, stderr: 0 },
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutDropped: 0,
      stderrDropped: 0,
    };
    j.foregroundPending = true;
    try {
      for (const stream of ['stdout', 'stderr'])
        j[`${stream}Fd`] = openSync(join(this.root, `${j.id}.${stream}`), 'wx+', 0o600);
    } catch (error) {
      this.cleanupJob(j);
      throw error;
    }
    c.active++;
    this.jobs.set(j.id, j);
    this.unreserveJob(owner);
    reservation.active = false;
    // ProxyCommand=false makes a lost mux fail closed rather than silently opening a fresh connection.
    j.child = launch(this.ssh, [
      ...this.base(c),
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPersist=no',
      '-o',
      'ProxyCommand=/bin/false',
      '-o',
      'ProxyJump=none',
      '-T',
      c.target.destination,
      command,
    ]);
    for (const stream of ['stdout', 'stderr'])
      j.child[stream].on('data', (chunk) => {
        j.firstOutputMs ??= performance.now() - j.started;
        j[`${stream}FirstOutputMs`] ??= performance.now() - j.started;
        const size = Math.min(chunk.length, this.logCap - j[`${stream}Bytes`]);
        if (size > 0) {
          writeSync(j[`${stream}Fd`], chunk, 0, size, j[`${stream}Bytes`]);
          j[`${stream}Bytes`] += size;
        }
        j[`${stream}Dropped`] += chunk.length - size;
      });
    const abort = () => this.stopJob(j, 'tool call aborted');
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timer = timeoutMs ? setTimeout(() => this.stopJob(j, 'execution timeout'), timeoutMs) : null;
    j.done = j.child.done.then((outcome) => {
      clearTimeout(timer);
      clearTimeout(j.killTimer);
      c.active--;
      c.queue[0]?.wake?.();
      j.exitCode = outcome.code;
      j.signal = outcome.signal ?? null;
      j.error = outcome.error ?? null;
      j.status = j.cancelReason || outcome.code === 255 || outcome.code === null ? 'unknown' : 'completed';
      j.durationMs = performance.now() - j.started;
      if (j.cancelAt !== undefined) j.channelCloseAfterCancelMs = performance.now() - j.cancelAt;
      // 255 can also be a deliberate remote exit. The next connect checks the
      // master; do not label a healthy transport broken solely from this code.
    });
    const waitAt = performance.now();
    try {
      await waitForJob(j, waitMs, signal);
      j.foregroundWaitMs = performance.now() - waitAt;
      return this.output(owner, { jobId: j.id, outputLimitBytes: limit });
    } finally {
      j.foregroundPending = false;
      signal?.removeEventListener('abort', abort);
    }
  }
  ownedJob(owner, jobId) {
    this.assertOwner(owner);
    const j = this.jobs.get(jobId);
    if (!j || j.owner !== owner) throw new Error('Job not found in this Session');
    return j;
  }
  output(owner, args) {
    const j = this.ownedJob(owner, args.jobId);
    const limit = integer(args.outputLimitBytes, 32768, 256, 262144, 'outputLimitBytes');
    const now = performance.now();
    const result = {
      jobId: j.id,
      connectionId: j.c.id,
      host: j.c.target.host,
      status: j.status,
      connectionReused: j.reused,
      generation: j.generation,
      exitCode: j.exitCode ?? null,
      exitCodeSource:
        j.cancelReason || j.exitCode === null || j.exitCode === undefined
          ? 'unknown'
          : j.exitCode === 255
            ? 'ambiguous-ssh-or-remote'
            : 'remote-command',
      durationMs: j.durationMs ?? now - j.started,
      cancelReason: j.cancelReason ?? null,
      cancelScope: j.cancelReason ? 'channel' : null,
      remoteTerminationVerified: null,
      error: j.error ?? null,
      executionMayHaveStarted: true,
      retrySafe: false,
      cancellationConfirmed: false,
      timing: {
        connectionMs: j.connectionMs,
        channelQueueMs: j.channelQueueMs,
        firstOutputMs: j.firstOutputMs ?? null,
        stdoutFirstOutputMs: j.stdoutFirstOutputMs ?? null,
        stderrFirstOutputMs: j.stderrFirstOutputMs ?? null,
        foregroundWaitMs: j.foregroundWaitMs ?? null,
        executionMs: j.durationMs ?? now - j.started,
        elapsedSinceRequestMs: now - j.requestedAt,
        remoteStartConfirmed: null,
        channelCloseAfterCancelMs: j.channelCloseAfterCancelMs ?? null,
      },
    };
    const cursor = args.cursor ?? { stdout: 0, stderr: 0 };
    const streams = ['stdout', 'stderr'];
    const from = {},
      available = {};
    for (const stream of streams) {
      from[stream] = integer(cursor[stream], 0, 0, j[`${stream}Bytes`], `${stream} cursor`);
      available[stream] = j[`${stream}Bytes`] - from[stream];
    }
    const budgets = {
      stdout: Math.min(Math.floor(limit / 2), available.stdout),
      stderr: Math.min(Math.floor(limit / 2), available.stderr),
    };
    let spare = limit - budgets.stdout - budgets.stderr;
    for (const stream of streams) {
      const extra = Math.min(spare, available[stream] - budgets[stream]);
      budgets[stream] += extra;
      spare -= extra;
    }
    if (args.outputMode !== undefined && !['inline', 'file'].includes(args.outputMode))
      throw new Error('Invalid outputMode');
    result.nextCursor = {};
    result.output = {};
    result.files = args.outputMode === 'file' ? {} : undefined;
    result.truncated = false;
    result.logLimitReached = false;
    for (const stream of streams) {
      let size;
      if (args.outputMode === 'file') {
        size = available[stream];
        // One reusable export slot per job/stream, no caller-controlled paths.
        const path = join(this.root, `${j.id}.export.${stream}`);
        const fd = openSync(
          path,
          constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
          0o600,
        );
        try {
          chmodSync(path, 0o600);
          const buf = Buffer.alloc(65536);
          for (let offset = 0; offset < size; ) {
            const n = readSync(
              j[`${stream}Fd`],
              buf,
              0,
              Math.min(buf.length, size - offset),
              from[stream] + offset,
            );
            if (!n) throw new Error('Unexpected end of retained log');
            writeSync(fd, buf, 0, n, offset);
            offset += n;
          }
        } finally {
          closeSync(fd);
        }
        result.files[stream] = {
          path,
          bytes: size,
          fromByte: from[stream],
          toByte: from[stream] + size,
          snapshot: true,
        };
        result[stream] = '';
      } else {
        const buf = Buffer.alloc(budgets[stream]);
        readSync(j[`${stream}Fd`], buf, 0, buf.length, from[stream]);
        const atEnd = from[stream] + buf.length === j[`${stream}Bytes`];
        size = utf8PrefixLength(buf, atEnd && j.status !== 'running');
        const bytes = buf.subarray(0, size);
        result[stream] = bytes.toString('utf8');
        result.output[stream] = { decodingLossy: !Buffer.from(result[stream], 'utf8').equals(bytes) };
      }
      result.nextCursor[stream] = from[stream] + size;
      const remaining = available[stream] - size;
      result.output[stream] = {
        ...result.output[stream],
        returnedBytes: size,
        remainingRetainedBytes: remaining,
        retainedBytes: j[`${stream}Bytes`],
        droppedBytes: j[`${stream}Dropped`],
        droppedFromByte: j[`${stream}Dropped`] ? j[`${stream}Bytes`] : null,
      };
      result.truncated ||= remaining > 0;
      result.logLimitReached ||= j[`${stream}Dropped`] > 0;
      j.delivered[stream] = Math.max(j.delivered[stream], result.nextCursor[stream]);
    }
    result.hasMoreOutput = result.truncated;
    result.retainedOutputComplete = j.status !== 'running' && !result.hasMoreOutput;
    result.outputComplete = j.status === 'completed' && !result.hasMoreOutput && !result.logLimitReached;
    result.outputMayGrow = j.status === 'running';
    result.quota = this.quota(owner);
    return result;
  }
  async jobOutput(owner, args, signal) {
    const j = this.ownedJob(owner, args.jobId);
    const ms = integer(args.waitMs, 0, 0, 30000, 'waitMs');
    j.readers = (j.readers ?? 0) + 1;
    try {
      if (j.status === 'running' && ms) await waitForJob(j, ms, signal);
      return this.output(owner, args);
    } finally {
      j.readers--;
    }
  }
  stopJob(j, reason) {
    if (j.status !== 'running' || j.cancelReason) return;
    j.cancelReason = reason;
    j.cancelAt = performance.now();
    j.child.kill('SIGTERM');
    j.killTimer = setTimeout(() => {
      j.child.kill('SIGKILL');
      // The mux master may still hold output FDs for remote descendants. Do not
      // let those descriptors keep local cancellation pending indefinitely.
      j.child.stdout.destroy();
      j.child.stderr.destroy();
    }, 1000);
  }
  async cancel(owner, jobId) {
    const j = this.ownedJob(owner, jobId);
    j.readers = (j.readers ?? 0) + 1;
    try {
      this.stopJob(j, 'requested by Session');
      await j.done;
      return this.output(owner, { jobId });
    } finally {
      j.readers--;
    }
  }
  async disposeSession(owner) {
    if (this.closedSessions.has(owner)) return;
    const connections = [...this.connections.values()].filter(
      (c) => c.owner === owner && c.status !== 'closed',
    );
    // Start disconnects before marking the owner closed; disconnect checks ownership.
    const pending = connections.map((c) => this.disconnect(owner, c.id, true));
    this.closedSessions.add(owner);
    await Promise.allSettled(pending);
    for (const [key, j] of this.jobs)
      if (j.owner === owner) {
        await j.done;
        this.cleanupJob(j);
      }
    for (const [key, c] of this.connections) if (c.owner === owner) this.connections.delete(key);
  }
  async dispose() {
    if (this.closed) return;
    const pending = [...new Set([...this.connections.values()].map((c) => c.owner))].map((owner) =>
      this.disposeSession(owner),
    );
    this.disposing = true;
    await Promise.all(pending);
    this.closed = true;
    const root = resolve(this.root);
    if (dirname(root) !== resolve(tmpdir()) || !root.split('/').at(-1).startsWith('sshtk-'))
      throw new Error('Unsafe runtime directory cleanup');
    rmSync(root, { recursive: true, force: true });
  }
}
