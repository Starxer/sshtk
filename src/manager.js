import {
  mkdtempSync,
  chmodSync,
  openSync,
  closeSync,
  writeSync,
  readSync,
  rmSync,
  constants,
} from 'node:fs';
import { performance } from 'node:perf_hooks';
import { tmpdir } from 'node:os';
import { basename, join, resolve, dirname } from 'node:path';
import { Owners, uniqueId } from './owners.js';
import { discoverAliases } from './ssh-config.js';
import { limits } from './config.js';
import { connectSSH } from './ssh.js';

export { discoverAliases };

const failure = (code, message, options) => Object.assign(new Error(message, options), { code });

export function integer(value, fallback, min, max, name) {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < min || n > max)
    throw failure('SSH_INVALID_ARGUMENT', `${name} must be an integer between ${min} and ${max}`);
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
const INLINE_LIMIT = 32 * 1024;
// Buffer stdin in the remote shell (not a file or an exec argument). A trailing
// sentinel preserves newlines across command substitution. Never evaluate a
// prefix when a channel closes early; byte length is checked in the C locale.
function stdinReceiver(bytes) {
  return `unset __sshtk_script
__sshtk_script=$(command -p cat && printf x) || exit 125
__sshtk_script=\${__sshtk_script%x}
(LC_ALL=C; [ "\${#__sshtk_script}" -eq ${bytes} ]) || { printf '%s\\n' 'sshtk: incomplete script' >&2; exit 125; }
exec </dev/null
eval "unset __sshtk_script
$__sshtk_script"`;
}

export function prepareCommand(args, maxCommandBytes = limits({}).maxCommandBytes) {
  if (
    typeof args.command !== 'string' ||
    !args.command ||
    args.command.includes('\0') ||
    !args.command.isWellFormed()
  )
    throw failure('SSH_INVALID_ARGUMENT', 'Invalid command: expected non-empty Unicode text without NUL');
  const commandBytes = Buffer.byteLength(args.command);
  if (commandBytes > maxCommandBytes) {
    throw Object.assign(
      new Error(
        `Command is ${commandBytes} UTF-8 bytes; limit is ${maxCommandBytes}. No command dispatched.`,
      ),
      {
        code: 'SSH_COMMAND_TOO_LARGE',
        commandBytes,
        maxCommandBytes,
        executionMayHaveStarted: false,
        retrySafe: true,
      },
    );
  }
  let pre = '';
  if (args.cwd !== undefined) text(args.cwd, 'cwd');
  if (args.env !== undefined) {
    if (!args.env || typeof args.env !== 'object' || Array.isArray(args.env))
      throw new Error('env must be an object');
    for (const [key, value] of Object.entries(args.env))
      pre += `export ${text(key, 'environment key', /^[A-Za-z_][A-Za-z0-9_]*$/)}=${quote(typeof value === 'string' && !value.includes('\0') ? value : text(null, 'environment value'))}; `;
  }
  const wrap = (script) => {
    const body = `${pre}exec sh -c ${quote(script)}`;
    return args.cwd === undefined ? body : `cd -- ${quote(args.cwd)} && { ${body}; }`;
  };
  if (commandBytes <= INLINE_LIMIT) {
    const remote = wrap(args.command);
    if (Buffer.byteLength(remote) <= INLINE_LIMIT) return { remote, commandBytes, transport: 'exec' };
  }
  const remote = wrap(stdinReceiver(commandBytes));
  const wrapperBytes = Buffer.byteLength(remote);
  if (wrapperBytes > INLINE_LIMIT)
    throw Object.assign(new Error(`Encoded cwd/env and SSH wrapper exceed ${INLINE_LIMIT} bytes`), {
      code: 'SSH_WRAPPER_TOO_LARGE', requiredBytes: wrapperBytes, executionMayHaveStarted: false, retrySafe: true,
    });
  return { remote, commandBytes, transport: 'stdin', input: args.command };
}

function jobDescription(value) {
  if (typeof value !== 'string') return {};
  const points = [];
  for (const point of value) {
    if (points.length === 256)
      return { description: points.join(''), descriptionTruncated: true };
    points.push(point);
  }
  return { description: value };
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

async function waitForConnection(connecting, signal) {
  if (!signal) return connecting;
  signal.throwIfAborted();
  let abort;
  const aborted = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([connecting, aborted]);
  } finally {
    signal.removeEventListener('abort', abort);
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
    this.sshConfigPath = config.sshConfigPath;
    this.limits = limits({ ...config, maxJobs: config.maxJobs === undefined ? config.maxJobsPerSession : config.maxJobs });
    this.maxConnections = this.limits.maxConnections;
    this.maxChannels = this.limits.maxChannelsPerConnection;
    this.maxJobs = this.limits.maxJobs;
    this.logCap = this.limits.maxLogBytesPerStream;
    this.totalCap = this.limits.maxTotalLogBytes;
    this.maxCommandBytes = this.limits.maxCommandBytes;
    this.connectSeconds = this.limits.connectTimeoutSeconds;
    this.diskBytes = 0;
    this.root = mkdtempSync(join(tmpdir(), 'sshtk-'));
    chmodSync(this.root, 0o700);
    this.connections = new Map();
    this.jobs = new Map();
    this.closedSessions = new Set();
    this.closed = false;
    this.reservations = new Map();
    this.owners = new Owners(this);
  }
  assertOwner(owner) {
    if (!owner || this.closed || this.disposing || this.closedSessions.has(owner))
      throw new Error('MCP session is closed');
  }
  target({ host }) {
    if (!this.config.allowed?.has(host)) throw failure('SSH_HOST_NOT_ALLOWED', 'SSH alias not allowed by this MCP server');
    if (!discoverAliases(this.sshConfigPath).includes(host))
      throw failure('SSH_HOST_NOT_CONFIGURED', 'SSH alias no longer configured');
    return { host };
  }
  view(c) {
    return {
      connectionId: c.id,
      ownerSessionId: c.owner,
      host: c.target.host,
      ...(c.note && { note: c.note }),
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
      throw failure('SSH_CONNECTION_NOT_FOUND', 'Connection not found in this Session');
    return c;
  }
  annotateConnection(owner, connectionId, note) {
    const c = this.owned(owner, connectionId);
    if (c.closing) throw failure('SSH_CONNECTION_BUSY', 'Connection is closing');
    c.note = note || undefined;
    return this.view(c);
  }
  async connect(owner, args, signal) {
    this.assertOwner(owner);
    signal?.throwIfAborted();
    const started = performance.now();
    let c;
    if ((args.host !== undefined) === (args.connectionId !== undefined))
      throw failure('SSH_INVALID_ARGUMENT', 'Specify exactly one of host and connectionId');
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
          throw failure('SSH_CONNECTION_LIMIT', 'Connection pool full; disconnect an idle connection');
        c = {
          id: uniqueId('conn', (key) => this.connections.has(key) ||
            [...this.jobs.values()].some((job) => job.c.id === key)),
          owner,
          key,
          target,
          note: args.note || undefined,
          status: 'disconnected',
          generation: 0,
          active: 0,
          queue: [],
          createdAt: new Date().toISOString(),
        };
        this.connections.set(c.id, c);
      }
    }
    if (c.closing || c.reconnecting) throw failure('SSH_CONNECTION_BUSY', 'Connection is closing or reconnecting');
    const previousGeneration = c.status === 'ready' ? c.generation : null;
    if (!c.connecting) {
      c.connecting = this.ensureReady(c).finally(() => {
        c.connecting = null;
      });
    }
    await waitForConnection(c.connecting, signal);
    this.assertOwner(owner);
    signal?.throwIfAborted();
    if (c.closing || c.status !== 'ready') throw failure('SSH_CONNECTION_NOT_READY', 'Connection is not ready');
    return { c, reused: previousGeneration === c.generation, connectionMs: performance.now() - started };
  }
  async reconnect(owner, connectionId, signal) {
    const c = this.owned(owner, connectionId);
    signal?.throwIfAborted();
    this.target(c.target);
    if (c.active || c.queue.length || c.connecting || c.closing || c.reconnecting) {
      throw failure('SSH_CONNECTION_BUSY', 'Connection busy; finish or cancel pending work before reconnecting');
    }
    c.reconnecting = true;
    try {
      await this.closeClient(c);
      this.assertOwner(owner);
      c.status = 'disconnected';
    } finally {
      c.reconnecting = false;
    }
    await this.connect(owner, { connectionId }, signal);
    return { ...this.view(c), reused: false };
  }
  async ensureReady(c) {
    if (c.status === 'ready') return;
    if (c.active || c.queue.length)
      throw failure('SSH_CONNECTION_BUSY', 'Connection lost with pending jobs; inspect their outcomes before reconnecting');
    this.target(c.target);
    if (this.closed || this.disposing || this.closedSessions.has(c.owner) || c.closing)
      throw new Error('Connection disposed');
    c.status = 'connecting';
    c.generation++;
    const controller = new AbortController();
    c.connectAbort = controller;
    try {
      const client = await connectSSH({
        host: c.target.host,
        configPath: this.sshConfigPath,
        timeoutMs: this.connectSeconds * 1000,
        signal: controller.signal,
      });
      const transport = { client, jobs: new Set() };
      c.transport = transport;
      client.on('error', (error) => {
        transport.error = error;
      });
      transport.closed = new Promise((resolveClose) => {
        client.once('close', () => {
          transport.closeError = transport.error?.message ?? 'SSH connection closed';
          if (c.transport === transport) {
            c.transport = null;
            if (!c.closing) c.status = 'broken';
            for (const ticket of c.queue) ticket.wake?.();
          }
          // ssh2 closes channel streams after emitting the client close event.
          setImmediate(() => {
            for (const j of transport.jobs) j.finish({ error: transport.closeError });
            resolveClose();
          });
        });
      });
      if (controller.signal.aborted) {
        await this.closeClient(c);
        controller.signal.throwIfAborted();
      }
      c.status = 'ready';
    } catch (error) {
      if (!c.closing) c.status = 'broken';
      throw failure('SSH_CONNECTION_FAILED', 'SSH connection failed: ' + error.message, { cause: error });
    } finally {
      c.connectAbort = null;
    }
  }
  async closeClient(c) {
    const transport = c.transport;
    if (!transport) return;
    transport.client.destroy();
    await transport.closed;
  }
  quota(owner) {
    const jobs = [...this.jobs.values()].filter((j) => j.owner === owner);
    const reserved = this.reservations.get(owner) ?? 0;
    // Only capacity remaining is process-wide. Usage and job detail are local.
    const pending = [...this.reservations.values()].reduce((sum, n) => sum + n, 0);
    const remaining = Math.max(0, this.maxJobs - this.jobs.size - pending);
    const exportedLogBytes = jobs.reduce((sum, j) => sum + j.exported.stdout + j.exported.stderr, 0);
    const retainedLogBytes = jobs.reduce((sum, j) => sum + j.stdoutBytes + j.stderrBytes, 0);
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
      failed: jobs.filter((j) => j.status === 'failed').length,
      unknown: jobs.filter((j) => j.status === 'unknown').length,
      releasable: jobs.filter((j) => j.status !== 'running' && !j.readers && !j.foregroundPending).length,
      maxTotalLogBytes: this.totalCap,
      usedLogBytes: exportedLogBytes + retainedLogBytes,
      remainingLogBytes: this.totalCap - this.diskBytes,
      exportedLogBytes,
      retainedLogBytes,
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
        throw failure('SSH_JOB_BUSY', `Job ${j.id} is running or being collected; release refused`);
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
        if (suffix === stream) {
          this.diskBytes -= j[`${stream}Bytes`];
          j[`${stream}Bytes`] = 0;
        } else {
          this.diskBytes -= j.exported[stream];
          j.exported[stream] = 0;
        }
      }
    }
    this.jobs.delete(j.id);
  }
  list(owner) {
    this.assertOwner(owner);
    return {
      quota: this.quota(owner),
      limits: this.limits,
      hosts: discoverAliases(this.sshConfigPath).filter((host) => this.config.allowed?.has(host)),
      allowDynamicHosts: false,
      connections: [...this.connections.values()]
        .filter((c) => c.owner === owner && c.status !== 'closed')
        .map((c) => this.view(c)),
      jobs: [...this.jobs.values()]
        .filter((j) => j.owner === owner)
        .map((j) => ({
          jobId: j.id,
          connectionId: j.c.id,
          ...j.summary,
          generation: j.generation,
          status: j.status,
          ...(j.status === 'failed' ? { exitCode: j.exitCode } : {}),
          retainedBytes: { stdout: j.stdoutBytes, stderr: j.stderrBytes },
          lastDeliveredCursor: { ...j.delivered },
          hasUnreadOutput: j.delivered.stdout < j.stdoutBytes || j.delivered.stderr < j.stderrBytes,
          logLimitReached: j.stdoutDropped > 0 || j.stderrDropped > 0,
        })),
    };
  }
  async disconnect(owner, connectionId, force = false) {
    const c = this.owned(owner, connectionId);
    if (c.reconnecting || c.closing) throw failure('SSH_CONNECTION_BUSY', 'Connection is closing or reconnecting');
    if ((c.active || c.queue.length) && !force)
      throw failure('SSH_CONNECTION_BUSY', 'Connection has active jobs; cancel them first or use force');
    return this.closeConnection(c);
  }
  closeConnection(c) {
    if (c.closing) return c.closing;
    c.closing = this.finishConnection(c);
    return c.closing;
  }
  async finishConnection(c) {
    c.connectAbort?.abort(new Error('Connection disposed'));
    for (const ticket of c.queue) ticket.wake?.();
    for (const j of this.jobs.values())
      if (j.c === c && j.status === 'running') this.stopJob(j, 'connection closed');
    await c.connecting?.catch(() => {});
    await this.closeClient(c);
    await Promise.all([...this.jobs.values()].filter((j) => j.c === c).map((j) => j.done));
    c.status = 'closed';
    c.note = undefined;
    this.connections.delete(c.id);
    return this.view(c);
  }
  async exec(owner, args, signal) {
    const command = prepareCommand(args, this.maxCommandBytes);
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
    const { host, connectionId } = args;
    const { c, reused, connectionMs } = await this.connect(owner, { host, connectionId }, signal);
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
          if (c.closing || c.status !== 'ready') throw failure('SSH_CONNECTION_NOT_READY', 'Connection no longer ready');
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
    if (c.status !== 'ready' || c.closing) throw failure('SSH_CONNECTION_NOT_READY', 'Connection is not ready');
    // Reservation remains counted through connection/queue waits and converts
    // synchronously into a retained job below.
    if (this.jobs.size >= this.maxJobs) throw new Error('Job reservation invariant violated');
    const j = {
      id: uniqueId('sshjob', (key) => this.jobs.has(key)),
      owner,
      c,
      summary: jobDescription(args.description),
      generation: c.generation,
      status: 'running',
      commandBytes: command.commandBytes,
      commandTransport: command.transport,
      exported: { stdout: 0, stderr: 0 },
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
    this.startJob(j, command, timeoutMs);
    const abort = () => this.stopJob(j, 'tool call aborted');
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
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
  startJob(j, command, timeoutMs) {
    const c = j.c;
    const transport = c.transport;
    const timer = timeoutMs ? setTimeout(() => this.stopJob(j, 'execution timeout'), timeoutMs) : null;
    j.done = new Promise((resolveDone) => {
      j.finish = ({ code, error }) => {
        if (j.status !== 'running') return;
        clearTimeout(timer);
        clearTimeout(j.cancelTimer);
        transport.jobs.delete(j);
        c.active--;
        c.queue[0]?.wake?.();
        j.exitCode = Number.isInteger(code) ? code : null;
        j.error = error ?? null;
        j.status = j.cancelReason || j.error || j.exitCode === null ? 'unknown'
          : j.exitCode === 0 ? 'completed' : 'failed';
        j.durationMs = performance.now() - j.started;
        if (j.cancelAt !== undefined) j.channelCloseAfterCancelMs = performance.now() - j.cancelAt;
        j.channel = null;
        j.finish = null;
        resolveDone();
      };
    });
    transport.jobs.add(j);
    try {
      transport.client.exec(command.remote, { pty: false }, (error, channel) => {
        if (error) {
          j.finish?.({ error: error.message });
          return;
        }
        const onChannelError = (error) => {
          channel.close();
          j.finish?.({ error: error.message });
        };
        channel.on('error', onChannelError);
        channel.stderr.on('error', onChannelError);
        if (j.status !== 'running') {
          channel.resume();
          channel.stderr.resume();
          channel.close();
          return;
        }
        j.channel = channel;
        j.remoteStartConfirmed = true;
        let closedStreams = 0;
        let exitCode;
        const finishStream = () => {
          if (++closedStreams === 2) j.finish?.({ code: exitCode, error: transport.closeError });
        };
        channel.once('close', (code) => {
          exitCode = code;
          finishStream();
        });
        channel.stderr.once('close', finishStream);
        channel.on('data', (chunk) => this.writeOutput(j, 'stdout', chunk));
        channel.stderr.on('data', (chunk) => this.writeOutput(j, 'stderr', chunk));
        if (j.cancelReason) channel.close();
        else {
          // The receiver needs EOF to verify the full script before evaluation.
          // A late write failure is not proof that the script never started.
          try {
            channel.end(command.input);
          } catch (error) {
            onChannelError(error);
          }
        }
      });
    } catch (error) {
      j.finish?.({ error: error.message });
    }
  }
  writeOutput(j, stream, chunk) {
    if (j.status !== 'running') return;
    j.firstOutputMs ??= performance.now() - j.started;
    j[`${stream}FirstOutputMs`] ??= performance.now() - j.started;
    // Once bytes are lost, retain only the contiguous prefix. Reclaimed
    // space must never make a cursor silently jump over a missing range.
    let stored = 0;
    if (!j[`${stream}Dropped`]) {
      const room = this.logCap - j[`${stream}Bytes`];
      const size = Math.min(chunk.length, room, this.totalCap - this.diskBytes);
      try {
        while (stored < size) {
          const n = writeSync(j[`${stream}Fd`], chunk, stored, size - stored, j[`${stream}Bytes`]);
          if (!n) throw new Error('No progress writing log');
          this.diskBytes += n;
          stored += n;
          j[`${stream}Bytes`] += n;
        }
        if (size < chunk.length) j[`${stream}Loss`] = size === room ? 'stream-limit' : 'total-limit';
      } catch (error) {
        j[`${stream}Loss`] = error.code || 'write-error';
      }
    }
    j[`${stream}Dropped`] += chunk.length - stored;
  }
  ownedJob(owner, jobId) {
    this.assertOwner(owner);
    const j = this.jobs.get(jobId);
    if (!j || j.owner !== owner) throw failure('SSH_JOB_NOT_FOUND', 'Job not found in this Session');
    return j;
  }
  exportLogs(j, from, available) {
    const requiredBytes = available.stdout + available.stderr;
    const replacing = j.exported.stdout + j.exported.stderr;
    if (this.diskBytes - replacing + requiredBytes > this.totalCap) {
      throw Object.assign(
        new Error('Snapshot exceeds total log quota; use inline output or release saved jobs'),
        {
          code: 'SSH_LOG_QUOTA',
          requiredBytes,
          quota: this.quota(j.owner),
        },
      );
    }
    // Preflight both streams before truncating either. Reclaim all old slots
    // before growing a replacement, even if the larger stream has changed.
    const fds = {},
      files = {};
    try {
      for (const stream of ['stdout', 'stderr']) {
        const path = join(this.root, `${j.id}.export.${stream}`);
        fds[stream] = openSync(
          path,
          constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
          0o600,
        );
        this.diskBytes -= j.exported[stream];
        j.exported[stream] = 0;
        chmodSync(path, 0o600);
        files[stream] = {
          path,
          bytes: available[stream],
          fromByte: from[stream],
          toByte: from[stream] + available[stream],
          snapshot: true,
        };
      }
      const buf = Buffer.alloc(65536);
      for (const stream of ['stdout', 'stderr']) {
        while (j.exported[stream] < available[stream]) {
          const offset = j.exported[stream];
          const n = readSync(
            j[`${stream}Fd`],
            buf,
            0,
            Math.min(buf.length, available[stream] - offset),
            from[stream] + offset,
          );
          if (!n) throw new Error('Unexpected end of retained log');
          for (let pos = 0; pos < n; ) {
            const written = writeSync(fds[stream], buf, pos, n - pos, offset + pos);
            if (!written) throw new Error('No progress writing snapshot');
            pos += written;
            j.exported[stream] += written;
            this.diskBytes += written;
          }
        }
      }
      return files;
    } finally {
      for (const fd of Object.values(fds)) closeSync(fd);
    }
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
      commandBytes: j.commandBytes,
      commandTransport: j.commandTransport,
      generation: j.generation,
      exitCode: j.exitCode ?? null,
      exitCodeSource:
        j.cancelReason || !Number.isInteger(j.exitCode) ? 'unknown' : 'remote-command',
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
        remoteStartConfirmed: j.remoteStartConfirmed ?? null,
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
    result.truncated = false;
    result.logLimitReached = false;
    if (args.outputMode === 'file') result.files = this.exportLogs(j, from, available);
    for (const stream of streams) {
      let size;
      if (args.outputMode === 'file') {
        size = available[stream];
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
        lossReason: j[`${stream}Loss`] ?? null,
        droppedFromByte: j[`${stream}Dropped`] ? j[`${stream}Bytes`] : null,
      };
      result.truncated ||= remaining > 0;
      result.logLimitReached ||= j[`${stream}Dropped`] > 0;
      j.delivered[stream] = Math.max(j.delivered[stream], result.nextCursor[stream]);
    }
    result.hasMoreOutput = result.truncated;
    result.retainedOutputComplete = j.status !== 'running' && !result.hasMoreOutput;
    result.outputComplete = ['completed', 'failed'].includes(j.status) && !result.hasMoreOutput && !result.logLimitReached;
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
    // A peer can withhold CHANNEL_CLOSE. Finish local cancellation without
    // dropping the shared transport or sending a process signal.
    j.cancelTimer = setTimeout(() => j.finish?.({}), 1000);
    j.channel?.close();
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
    this.closedSessions.add(owner);
    const pending = connections.map((c) => this.closeConnection(c));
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
    this.owners.dispose();
    // A disconnected connection can still have retained job logs.
    const owners = new Set([...this.connections.values(), ...this.jobs.values()].map((v) => v.owner));
    const pending = [...owners].map((owner) => this.disposeSession(owner));
    this.disposing = true;
    try {
      await Promise.all(pending);
      this.closed = true;
      const root = resolve(this.root);
      if (dirname(root) !== resolve(tmpdir()) || !basename(root).startsWith('sshtk-'))
        throw new Error('Unsafe runtime directory cleanup');
      rmSync(root, { recursive: true, force: true });
    } finally {
      await this.hostMemory?.close();
    }
  }
}
