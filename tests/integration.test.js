import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, statSync, fstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fixtureShell, startSshFixture } from './ssh-fixture.js';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import ssh2 from 'ssh2';
const packageRoot = process.env.SSHTK_TEST_PACKAGE_DIR || fileURLToPath(new URL('../', import.meta.url));
const { SshManager, prepareCommand, quote } = await import(pathToFileURL(join(packageRoot, 'src/manager.js')).href);
const approved = new Set(['fixture', 'viajump']);
let root, fixture, manager;
const command = (...args) => execFileSync(args[0], args.slice(1), { encoding: 'utf8' });
before(async () => {
  root = mkdtempSync(join(tmpdir(), 'sshtk-test-测试 space-'));
  fixture = await startSshFixture(root, quote);
  manager = new SshManager({
    allowed: approved,
    sshConfigPath: join(root, 'ssh_config'),
    connectTimeoutSeconds: 3,
  });
});
after(async () => {
  await manager?.dispose();
  await fixture?.close();
  if (root) {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('sshtk-test-'));
    rmSync(root, { recursive: true, force: true });
  }
});
test('remote cwd failure cannot fall through when env is supplied', () => {
  assert.equal(prepareCommand({ command: 'true', cwd: '/no path', env: { X: 'a b' } }).remote,
    "cd -- '/no path' && { export X='a b'; exec sh -c 'true'; }");
  assert.equal(quote("a'b"), "'a'\\''b'");
  if (!fixtureShell) return;
  const result = spawnSync(
    fixtureShell,
    [
      '-c',
      prepareCommand({ command: 'printf SHOULD_NOT_RUN', cwd: '/sshtk-nonexistent', env: { X: 'value' } }).remote,
    ],
    { encoding: 'utf8' },
  );
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(
    command(fixtureShell, '-c', prepareCommand({ command: 'printf "%s" "$X"', env: { X: "a'b ; $(false)" } }).remote),
    "a'b ; $(false)",
  );
});
test('UTF-8 byte limits apply before dispatch and large scripts are buffered before execution', async () => {
  const m = new SshManager({
    allowed: approved,
    sshConfigPath: join(root, 'ssh_config'),
    maxCommandBytes: 524288,
  });
  try {
    const over = '中'.repeat(174763);
    await assert.rejects(
      m.exec('scripts', { host: 'fixture', command: over }),
      (e) =>
        e.code === 'SSH_COMMAND_TOO_LARGE' &&
        e.commandBytes === 524289 &&
        e.maxCommandBytes === 524288 &&
        !e.executionMayHaveStarted,
    );
    assert.equal(m.list('scripts').connections.length, 0);
    assert.equal(m.quota('scripts').reserved, 0);
    assert.throws(() => prepareCommand({ command: 'ok\0bad' }), /Invalid command/);
    assert.throws(() => prepareCommand({ command: '\ud800' }), /Invalid command/);
    assert.throws(() => prepareCommand({ command: 'true', env: { X: 'a'.repeat(32768) } }),
      { code: 'SSH_WRAPPER_TOO_LARGE', executionMayHaveStarted: false });
    assert.equal(prepareCommand({command: '#' + "'".repeat(9000)}).transport, 'stdin');
    const short = await m.exec('scripts', {
      host: 'fixture',
      command: 'printf ' + 'a'.repeat(6000),
    });
    assert.equal(short.stdout, 'a'.repeat(6000));
    assert.equal(short.commandTransport, 'exec');
    if (!fixtureShell) return;
    const script = `printf 'start:'\n#${'脚本😀'.repeat(5000)}\nif read -r x; then exit 42; fi\ncat <<'END'\nhello ' world\nEND\nprintf '%s:%s' "$X" "$PWD"\nexit 7\n\n`;
    const args = { connectionId: short.connectionId, command: script, cwd: '/', env: { X: "a'b; $HOME" } };
    const prepared = prepareCommand(args);
    assert.equal(prepared.transport, 'stdin');
    for (const partial of [script.slice(0, 25), script.slice(0, -1)]) {
      const result = spawnSync(fixtureShell, ['-c', prepared.remote], { input: partial, encoding: 'utf8' });
      assert.equal(result.status, 125);
      assert.equal(result.stdout, '');
    }
    const long = await m.exec('scripts', args);
    assert.equal(long.commandTransport, 'stdin');
    assert.equal(long.connectionReused, true);
    assert.equal(long.exitCode, 7, long.stderr);
    assert.equal(long.stdout, `start:hello ' world\na'b; $HOME:/`);
    const prefix = 'printf exact\n#';
    const exact = await m.exec('scripts', {
      host: 'fixture',
      command: prefix + 'x'.repeat(524288 - prefix.length),
      waitMs: 0,
    });
    const end = await m.jobOutput('scripts', { jobId: exact.jobId, waitMs: 5000 });
    assert.equal(end.stdout, 'exact', end.stderr);
    assert.equal(end.commandBytes, 524288);
    assert.equal(end.exitCode, 0);
    const failed = await m.exec('scripts', { ...args, cwd: '/sshtk-nonexistent' });
    assert.notEqual(failed.exitCode, 0);
    assert.equal(failed.stdout, '');
  } finally {
    await m.dispose();
  }
});

test('a configured 1 MiB script travels intact over an SSH2 channel', async () => {
  const m = new SshManager({ allowed: approved, sshConfigPath: join(root, 'ssh_config'), maxCommandBytes: 1048576 });
  try {
    const script = 'printf one-mebibyte'.padStart(1048576, ' ');
    const result = await m.exec('large', { host: 'fixture', command: script });
    assert.equal(result.commandBytes, 1048576);
    assert.equal(result.commandTransport, 'stdin');
    assert.equal(result.stdout, 'one-mebibyte', result.stderr);
    assert.equal(result.exitCode, 0);
  } finally {
    await m.dispose();
  }
});

test('a failed local write records loss without closing the SSH channel', () => {
  const job = { status: 'running', stdoutFd: -1, stdoutBytes: 0, stdoutDropped: 0, started: performance.now() };
  const previous = manager.quota('one').usedLogBytes;
  manager.writeOutput(job, 'stdout', Buffer.from('ab'));
  manager.writeOutput(job, 'stdout', Buffer.from('cd'));
  assert.equal(job.status, 'running');
  assert.equal(job.stdoutBytes, 0);
  assert.equal(job.stdoutDropped, 4);
  assert.ok(job.stdoutLoss);
  assert.equal(manager.quota('one').usedLogBytes, previous);
});

test('process log budget covers both streams, concurrent jobs and replacement snapshots', async () => {
  const m = new SshManager({
    allowed: approved,
    sshConfigPath: join(root, 'ssh_config'),
    maxTotalLogBytes: 4096,
    maxLogBytesPerStream: 3072,
  });
  try {
    const run = (command) => m.exec('disk', { host: 'fixture', command });
    const job = await run('printf %01024d 1');
    const snapshot = (cursor) => m.output('disk', { jobId: job.jobId, outputMode: 'file', cursor });
    assert.equal(snapshot().quota.usedLogBytes, 2048);
    assert.equal(snapshot().quota.usedLogBytes, 2048);
    const suffix = snapshot({ stdout: 512 });
    assert.equal(suffix.quota.exportedLogBytes, 512);
    assert.equal(suffix.quota.usedLogBytes, 1536);
    const others = await Promise.all([run('printf %02000d 2 >&2'), run('printf %02000d 3')]);
    assert.equal(m.quota('disk').usedLogBytes, 4096);
    assert.equal(m.quota('disk').remainingLogBytes, 0);
    assert.equal(
      others.reduce((n, o) => n + o.output.stdout.droppedBytes + o.output.stderr.droppedBytes, 0),
      1440,
    );
    assert.ok(
      others.some((o) => Object.values(o.output).some((stream) => stream.lossReason === 'total-limit')),
    );
    assert.throws(
      () => snapshot(),
      (e) => e.code === 'SSH_LOG_QUOTA' && e.requiredBytes === 1024,
    );
    assert.equal(statSync(suffix.files.stdout.path).size, 512);
    const released = m.releaseJobs('disk', { jobIds: [job.jobId], confirmDiscard: true });
    assert.equal(released.quota.remainingLogBytes, 1536);
    assert.equal(released.quota.exportedLogBytes, 0);
    m.releaseJobs('disk', { jobIds: others.map((o) => o.jobId), confirmDiscard: true });
    assert.equal(m.quota('disk').usedLogBytes, 0);
    const stream = await run('printf %04000d 0');
    assert.equal(stream.output.stdout.lossReason, 'stream-limit');
    assert.equal(stream.quota.remainingLogBytes, 1024);
    const live = await m.exec('disk', {
      host: 'fixture',
      command: 'printf %02048d 1; sleep 1; printf tail',
      waitMs: 0,
    });
    const partial = await m.jobOutput('disk', { jobId: live.jobId, waitMs: 600 });
    assert.equal(partial.output.stdout.droppedBytes, 1024);
    m.releaseJobs('disk', { jobIds: [stream.jobId], confirmDiscard: true });
    const end = await m.jobOutput('disk', { jobId: live.jobId, waitMs: 3000 });
    assert.equal(end.output.stdout.droppedBytes, 1028);
    assert.equal(end.output.stdout.retainedBytes, 1024);
    assert.equal(end.outputComplete, false);
  } finally {
    await m.dispose();
  }
});

test('config validates keys, paths and numeric bounds; explicit host env replaces the approved list', async () => {
  const { localConfig } = await import(pathToFileURL(join(packageRoot, 'src/config.js')).href);
  const file = join(root, 'policy.json');
  const save = (options) => writeFileSync(file, JSON.stringify({ hosts: ['fixture'], ...options }));
  save({ maxJobs: 12, maxConnections: 2, maxChannelsPerConnection: 2 });
  const config = localConfig({ SSHTK_MCP_CONFIG: file, SSHTK_MCP_HOSTS: 'viajump' });
  assert.deepEqual([...config.allowed], ['viajump']);
  assert.equal(config.maxJobs, 12);
  assert.equal(config.maxConnections, 2);
  assert.throws(() => localConfig({ SSHTK_MCP_HOSTS: '' }, file), /approved/);
  assert.throws(() => localConfig({}, 'relative.json'), /absolute/);
  for (const bad of [
    { maxCommandBytes: 0 },
    { maxTotalLogBytes: null },
    { maxJobs: 1.2 },
    { extra: true },
    { hosts: ['*'] },
    { sshConfigPath: 'relative' },
  ]) {
    save(bad);
    assert.throws(() => localConfig({}, file));
  }
  writeFileSync(file, ' '.repeat(65537));
  assert.throws(() => localConfig({}, file), /64 KiB/);
  writeFileSync(file, '{');
  assert.throws(() => localConfig({}, file), /Invalid MCP config JSON/);
});

test('IdentitiesOnly can authenticate via agent with only a public key file', async (t) => {
  const key = ssh2.utils.parseKey(readFileSync(join(root, 'client')));
  const publicKey = join(root, 'agent.pub');
  writeFileSync(publicKey, key.type + ' ' + key.getPublicSSH().toString('base64'));
  const endpoint = process.platform === 'win32'
    ? '\\\\.\\pipe\\sshtk-' + randomUUID()
    : join(root, 'a');
  let signatures = 0;
  const agent = createServer((socket) => {
    const protocol = new ssh2.AgentProtocol(false);
    protocol.on('identities', (request) => protocol.getIdentitiesReply(request, [key]));
    protocol.on('sign', (request, identity, data, flags) => {
      assert.deepEqual(identity.getPublicSSH(), key.getPublicSSH());
      signatures++;
      protocol.signReply(request, key.sign(data, flags.hash));
    });
    socket.pipe(protocol).pipe(socket);
  });
  agent.listen(endpoint);
  await once(agent, 'listening');
  const path = join(root, 'agent.conf');
  const config = readFileSync(join(root, 'ssh_config'), 'utf8')
    .replace(/IdentityFile .+/, 'IdentityFile "' + publicKey + '"\n  IdentityAgent "' + endpoint + '"');
  writeFileSync(path, config);
  const m = new SshManager({ allowed: approved, sshConfigPath: path, connectTimeoutSeconds: 4 });
  t.after(async () => {
    await m.dispose();
    await new Promise((resolve) => agent.close(resolve));
  });
  await m.connect('agent', { host: 'fixture' });
  assert.equal(signatures, 1);
});

test('each hop verifies its host key and a two-hop route can be disposed', async (t) => {
  const path = join(root, 'chain.conf');
  const base = readFileSync(join(root, 'ssh_config'), 'utf8');
  const m = new SshManager({ allowed: approved, sshConfigPath: path, connectTimeoutSeconds: 6 });
  t.after(() => m.dispose());
  for (const alias of ['fixture', 'hop', 'viajump']) {
    writeFileSync(path, `Host ${alias}\n  HostKeyAlias untrusted.invalid\nHost fixture\n  ProxyJump hop,viajump\n` + base);
    await assert.rejects(m.connect('chain', { host: 'fixture' }), /Host key verification failed/i);
  }
  writeFileSync(path, 'Host fixture\n  ProxyJump hop,viajump\n' + base);
  const result = await m.exec('chain', { host: 'fixture', command: 'printf chain', waitMs: 3000 });
  assert.equal(result.stdout, 'chain');
  assert.equal(result.exitCode, 0);
});

test('persistent reuse, local config precedence, isolation, incremental logs', async () => {
  const first = await manager.exec('one', {
    host: 'fixture',
    port: 1,
    user: 'invalid',
    command: 'printf first',
    waitMs: 1000,
  });
  assert.equal(first.stdout, 'first');
  assert.equal(first.exitCode, 0);
  const second = await manager.exec('one', { host: 'fixture', command: 'printf second', waitMs: 1000 });
  assert.equal(second.connectionId, first.connectionId);
  assert.equal(second.generation, first.generation);
  assert.equal(second.connectionReused, true);
  assert.equal(fixture.clientFor('printf second'), fixture.clientFor('printf first'));
  const another = await manager.exec('two', { host: 'fixture', command: 'printf isolated', waitMs: 1000 });
  assert.notEqual(another.connectionId, first.connectionId);
  assert.notEqual(
    fixture.clientFor('printf first'),
    fixture.clientFor('printf isolated'),
  );
  assert.throws(() => manager.output('two', { jobId: first.jobId }), /not found/);
  await assert.rejects(manager.connect('two', { connectionId: first.connectionId }), /not found/);
  const job = await manager.exec('one', {
    host: 'fixture',
    command: 'printf begin; sleep 0.3; printf end',
    waitMs: 0,
  });
  assert.equal(job.status, 'running');
  const complete = await manager.jobOutput('one', { jobId: job.jobId, cursor: job.nextCursor, waitMs: 1000 });
  assert.equal(job.stdout + complete.stdout, 'beginend');
  assert.equal(complete.status, 'completed');
});
test('native jump connection works', async () => {
  const result = await manager.exec('jump-session', {
    host: 'viajump',
    command: 'printf jump-ok',
    waitMs: 1000,
  });
  assert.equal(result.stdout, 'jump-ok');
  assert.equal(result.exitCode, 0);
});
test('bounded logs, timeout uncertainty, reconnect generation, close invalidation', async () => {
  const result = await manager.exec('three', {
    host: 'fixture',
    command: 'printf %01000d 1',
    waitMs: 1000,
    outputLimitBytes: 256,
  });
  assert.equal(result.truncated, true);
  assert.equal(Buffer.byteLength(result.stdout), 256);
  const c = manager.owned('three', result.connectionId);
  const closed = c.transport.closed;
  fixture.drop('printf %01000d 1');
  await closed;
  const next = await manager.exec('three', {
    connectionId: c.id,
    command: 'printf reconnected',
    waitMs: 1000,
  });
  assert.equal(next.generation, 2);
  assert.equal(next.stdout, 'reconnected');
  const timed = await manager.exec('three', {
    connectionId: c.id,
    command: 'sleep 5',
    timeoutMs: 100,
    waitMs: 2000,
  });
  assert.equal(timed.status, 'unknown');
  assert.equal(timed.retrySafe, false);
  assert.equal(timed.cancellationConfirmed, false);
  await manager.disconnect('three', c.id);
  await assert.rejects(manager.connect('three', { connectionId: c.id }), /not found/);
});
test('lost transport never replays a dispatched command', async () => {
  const job = await manager.exec('loss', {
    host: 'fixture',
    command: 'printf dispatched; sleep 5; printf finished',
    waitMs: 100,
  });
  const c = manager.owned('loss', job.connectionId);
  fixture.drop('printf dispatched; sleep 5; printf finished');
  const outcome = await manager.jobOutput('loss', { jobId: job.jobId, waitMs: 2000 });
  assert.equal(outcome.status, 'unknown');
  assert.equal(outcome.retrySafe, false);
  assert.equal(outcome.executionMayHaveStarted, true);
  assert.equal(outcome.stdout.includes('finished'), false);
  assert.equal(c.generation, 1);
});
test('dynamic budgets, completeness and unread history', async () => {
  for (const command of [
    'printf %08000d 1',
    'printf %08000d 1 >&2',
    'printf %08000d 1; printf %08000d 2 >&2',
  ]) {
    const first = await manager.exec('budget', {
      host: 'fixture',
      command,
      waitMs: 2000,
      outputLimitBytes: 8192,
    });
    assert.equal(first.status, 'completed');
    assert.ok(first.output.stdout.returnedBytes + first.output.stderr.returnedBytes <= 8192);
    if (!first.stderr || !first.stdout) assert.equal(first.outputComplete, true);
    else {
      assert.equal(first.hasMoreOutput, true);
      assert.equal(first.outputComplete, false);
      assert.equal(manager.list('budget').jobs.find((j) => j.jobId === first.jobId).hasUnreadOutput, true);
      const next = manager.output('budget', {
        jobId: first.jobId,
        cursor: first.nextCursor,
        outputLimitBytes: 8192,
      });
      assert.equal(next.outputComplete, true);
      assert.equal(Buffer.byteLength(first.stdout + next.stdout), 8000);
      assert.equal(Buffer.byteLength(first.stderr + next.stderr), 8000);
      assert.equal(manager.list('budget').jobs.find((j) => j.jobId === first.jobId).hasUnreadOutput, false);
    }
  }
});
test('UTF-8 pagination preserves Chinese and emoji', async () => {
  const expected = '中文😀'.repeat(100);
  const { jobId } = await manager.exec('utf8', {
    host: 'fixture',
    command: `printf '%s' '${expected}'`,
    waitMs: 0,
  });
  // hasMoreOutput only describes retained bytes, not whether the job is done.
  // Wait for completion, then read from byte zero even if exec returned data.
  let page = await manager.jobOutput('utf8', { jobId, waitMs: 30000, outputLimitBytes: 256 });
  assert.equal(page.status, 'completed', `UTF-8 job ${jobId}: ${page.status}, ${page.error ?? page.stderr}`);
  assert.equal(page.exitCode, 0, page.stderr);
  assert.equal(page.hasMoreOutput, true);
  let output = '';
  for (;;) {
    assert.equal(page.output.stdout.decodingLossy, false);
    assert.ok(page.output.stdout.returnedBytes > 0 && page.output.stdout.returnedBytes <= 256);
    output += page.stdout;
    assert.equal(page.nextCursor.stdout, Buffer.byteLength(output));
    if (!page.hasMoreOutput) break;
    page = manager.output('utf8', { jobId, cursor: page.nextCursor, outputLimitBytes: 256 });
  }
  assert.equal(output, expected);
  assert.equal(page.outputComplete, true);
  const split = await manager.exec('utf8', {
    host: 'fixture',
    command: "printf '\\344\\270'; sleep 0.4; printf '\\255'",
    waitMs: 100,
  });
  assert.equal(split.stdout, '');
  assert.equal(split.nextCursor.stdout, 0);
  const end = await manager.jobOutput('utf8', { jobId: split.jobId, cursor: split.nextCursor, waitMs: 30000 });
  assert.equal(end.status, 'completed', `Split UTF-8 job ${split.jobId}: ${end.status}, ${end.error ?? end.stderr}`);
  assert.equal(end.exitCode, 0, end.stderr);
  assert.equal(end.outputComplete, true);
  assert.equal(end.stdout, '中');
  assert.equal(end.output.stdout.decodingLossy, false);
});
test('private file snapshots, dropped-byte accounting and cleanup', async () => {
  const limited = new SshManager({
    allowed: approved,
    sshConfigPath: join(root, 'ssh_config'),
    maxLogBytesPerStream: 1024,
  });
  try {
    const job = await limited.exec('export', {
      host: 'fixture',
      command: 'printf %02000d 1',
      waitMs: 2000,
      outputLimitBytes: 256,
    });
    assert.equal(job.output.stdout.droppedBytes, 976);
    assert.equal(job.outputComplete, false);
    assert.equal(job.output.stdout.droppedFromByte, 1024);
    assert.throws(() => limited.output('other', { jobId: job.jobId, outputMode: 'file' }), /not found/);
    const saved = await limited.jobOutput('export', {
      jobId: job.jobId,
      cursor: job.nextCursor,
      outputMode: 'file',
    });
    assert.equal(saved.stdout, '');
    assert.equal(saved.files.stdout.bytes, 768);
      if (process.platform !== 'win32') assert.equal(statSync(saved.files.stdout.path).mode & 0o777, 0o600);
    assert.equal(readFileSync(saved.files.stdout.path).length, 768);
    assert.equal(saved.hasMoreOutput, false);
    assert.equal(saved.outputComplete, false);
    assert.equal(saved.retainedOutputComplete, true);
    await limited.disposeSession('export');
    assert.equal(existsSync(saved.files.stdout.path), false);
  } finally {
    await limited.dispose();
  }
});
test('timing, explicit and missing exit status, and no implicit set-e', async () => {
  const delayed = await manager.exec('timing', {
    host: 'fixture',
    command: 'sleep 0.2; printf delayed',
    waitMs: 2000,
  });
  assert.ok(delayed.timing.connectionMs >= 0);
  assert.ok(delayed.timing.firstOutputMs >= 150);
  assert.equal(delayed.timing.remoteStartConfirmed, true);
  assert.equal(delayed.exitCodeSource, 'remote-command');
  const silent = await manager.exec('timing', { host: 'fixture', command: 'true', waitMs: 2000 });
  assert.equal(silent.timing.firstOutputMs, null);
  assert.equal(silent.outputComplete, true);
  const failed = await manager.exec('timing', { host: 'fixture', command: 'exit 7', waitMs: 2000 });
  assert.equal(failed.exitCode, 7);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.outputComplete, true);
  const explicit = await manager.exec('timing', { host: 'fixture', command: 'exit 255', waitMs: 2000 });
  assert.equal(explicit.status, 'failed');
  assert.equal(explicit.exitCode, 255);
  assert.equal(explicit.exitCodeSource, 'remote-command');
  assert.equal(explicit.outputComplete, true);
  const unknown = await manager.exec('timing', { host: 'fixture', command: 'fixture-close-without-exit', waitMs: 2000 });
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.exitCode, null);
  assert.equal(unknown.exitCodeSource, 'unknown');
  assert.equal(unknown.outputComplete, false);
  const next = await manager.exec('timing', { host: 'fixture', command: 'false; true', waitMs: 2000 });
  assert.equal(next.generation, explicit.generation);
  assert.equal(next.exitCode, 0);
  const long = await manager.exec('timing', { host: 'fixture', command: 'sleep 3', waitMs: 0 });
  const cancelled = await manager.cancel('timing', long.jobId);
  assert.equal(cancelled.cancelScope, 'channel');
  assert.equal(cancelled.remoteTerminationVerified, null);
  assert.equal(cancelled.outputComplete, false);
  assert.ok(cancelled.timing.channelCloseAfterCancelMs >= 0);
});
test('release recovers quota without reconnecting and closes log descriptors', async () => {
  const m = new SshManager({
    allowed: approved,
    sshConfigPath: join(root, 'ssh_config'),
    maxJobsPerSession: 1,
  });
  try {
    let first;
    for (let n = 0; n < 8; n++) {
      const job = await m.exec('release', { host: 'fixture', command: 'printf retained', waitMs: 2000 });
      first ??= job;
      assert.equal(job.connectionId, first.connectionId);
      assert.equal(job.generation, first.generation);
      const saved = await m.jobOutput('release', { jobId: job.jobId, outputMode: 'file' });
      const record = m.ownedJob('release', job.jobId),
        fd = record.stdoutFd;
      const originalConnect = m.connect;
      m.connect = () => {
        throw new Error('must not attempt connection');
      };
      await assert.rejects(
        m.exec('release', { host: 'fixture', command: 'true' }),
        (error) =>
          error.code === 'SSH_JOB_HISTORY_LIMIT' &&
          error.executionMayHaveStarted === false &&
          error.quota.used === 1,
      );
      m.connect = originalConnect;
      assert.throws(() => m.releaseJobs('other', { jobIds: [job.jobId], confirmDiscard: true }), /not found/);
      assert.throws(() => m.releaseJobs('release', { jobIds: [job.jobId] }), /confirmDiscard/);
      const result = m.releaseJobs('release', { jobIds: [job.jobId], confirmDiscard: true });
      assert.equal(result.quota.remaining, 1);
      assert.equal(existsSync(saved.files.stdout.path), false);
      assert.throws(() => fstatSync(fd), { code: 'EBADF' });
      assert.throws(() => m.output('release', { jobId: job.jobId }), /not found/);
    }
  } finally {
    await m.dispose();
  }
});
test('reservations bound concurrent dispatch and failed connects free reservations', async () => {
  const m = new SshManager({
    allowed: approved,
    sshConfigPath: join(root, 'ssh_config'),
    maxJobsPerSession: 1,
  });
  try {
    const pending = m.exec('race', { host: 'fixture', command: 'sleep 0.2', waitMs: 0 });
    assert.equal(m.quota('race').reserved, 1);
    await assert.rejects(m.exec('race', { host: 'fixture', command: 'true' }), /Job history limit/);
    const job = await pending;
    assert.equal(m.quota('race').reserved, 0);
    assert.equal(m.quota('race').used, 1);
    assert.throws(() => m.releaseJobs('race', { jobIds: [job.jobId], confirmDiscard: true }), /running/);
    const collecting = m.jobOutput('race', { jobId: job.jobId, waitMs: 2000 });
    await m.jobs.get(job.jobId).done;
    // Awaited read owns the task until it has rendered its result.
    await collecting;
    m.releaseJobs('race', { jobIds: [job.jobId], confirmDiscard: true });
    const original = m.connect;
    m.connect = async () => {
      throw new Error('fixture connect failure');
    };
    await assert.rejects(m.exec('race', { host: 'fixture', command: 'true' }), /connect failure/);
    assert.equal(m.quota('race').reserved, 0);
    m.connect = original;
  } finally {
    await m.dispose();
  }
});
test('release batch validates all jobs and unknown evidence requires confirmation', async () => {
  const done = await manager.exec('batch', { host: 'fixture', command: 'true', waitMs: 2000 });
  const unknown = await manager.exec('batch', { host: 'fixture', command: 'fixture-close-without-exit', waitMs: 2000 });
  assert.throws(
    () => manager.releaseJobs('batch', { jobIds: [done.jobId, 'missing'], confirmDiscard: true }),
    /not found/,
  );
  assert.ok(manager.ownedJob('batch', done.jobId));
  assert.throws(
    () => manager.releaseJobs('batch', { jobIds: [unknown.jobId], confirmDiscard: false }),
    /confirmDiscard/,
  );
  const result = manager.releaseJobs('batch', { jobIds: [done.jobId, unknown.jobId], confirmDiscard: true });
  assert.equal(result.released.length, 2);
  assert.equal(result.remoteSignalsSent, false);
});
test('queue cancellation releases its reservation; low quota warns without discarding logs', async () => {
  const m = new SshManager({
    allowed: approved,
    sshConfigPath: join(root, 'ssh_config'),
    maxChannelsPerConnection: 1,
    maxJobsPerSession: 2,
  });
  try {
    const first = await m.exec('test', { host: 'fixture', command: 'sleep 1', waitMs: 0 });
    assert.equal(first.quota.low, false);
    const connectionId = first.connectionId;
    const controller = new AbortController();
    const pending = m.exec(
      'test',
      { connectionId, command: 'true', queueTimeoutMs: 3000 },
      controller.signal,
    );
    for (let i = 0; i < 50 && !m.list('test').connections[0].queuedJobs; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const state = m.list('test');
    assert.equal(state.connections[0].queuedJobs, 1);
    assert.equal(state.connections[0].availableChannels, 0);
    assert.equal(state.quota.reserved, 1);
    await assert.rejects(m.reconnect('test', connectionId), /busy/);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(m.list('test').connections[0].queuedJobs, 0);
    assert.equal(m.quota('test').reserved, 0);
    await m.jobOutput('test', { jobId: first.jobId, waitMs: 2000 });
    const last = await m.exec('test', { connectionId, command: 'true' });
    assert.equal(last.quota.low, true);
    assert.match(last.quota.warning, /ssh_job_release/);
    assert.equal(m.list('test').jobs.length, 2);
    assert.equal(m.releaseJobs('test', { jobIds: [first.jobId], confirmDiscard: true }).quota.low, false);
  } finally {
    await m.dispose();
  }
});
test('bounded queue admits jobs in order and forced disconnect wakes all waiters', async () => {
  const m = new SshManager({
    allowed: approved,
    sshConfigPath: join(root, 'ssh_config'),
    maxChannelsPerConnection: 1,
  });
  try {
    const { connectionId } = await m.exec('queue', { host: 'fixture', command: 'sleep 0.4', waitMs: 0 });
    const enqueue = (command) => m.exec('queue', { connectionId, command, waitMs: 0, queueTimeoutMs: 3000 });
    const dispatched = [];
    const next = enqueue('sleep 1').then((job) => {
      dispatched.push(job.jobId);
      return job;
    });
    const others = Promise.allSettled([enqueue('true'), enqueue('true')]);
    const running = await next;
    assert.equal(m.view(m.owned('queue', connectionId)).queuedJobs, 2);
    assert.deepEqual(
      m
        .list('queue')
        .jobs.slice(1)
        .map((j) => j.jobId),
      dispatched,
    );
    await m.disconnect('queue', connectionId, true);
    for (const result of await others) {
      assert.equal(result.status, 'rejected');
      assert.match(result.reason.message, /no longer ready/);
    }
    assert.equal(m.quota('queue').reserved, 0);
    assert.equal(m.output('queue', { jobId: running.jobId }).status, 'unknown');
  } finally {
    await m.dispose();
  }
});
const entry = join(packageRoot, 'src/server.js');
async function startMcp(t, configFile) {
  const client = new Client({ name: 'sshtk-integration', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: configFile ? [entry, '--config', configFile] : [entry],
    env: configFile ? { SSHTK_MCP_CONFIG: join(root, 'unused.json') } : { SSHTK_MCP_HOSTS: 'fixture,viajump', SSHTK_MCP_SSH_CONFIG: join(root, 'ssh_config') },
    stderr: 'pipe',
  });
  let errors = '';
  transport.stderr.on('data', (chunk) => {
    errors += chunk;
  });
  t.after(() => client.close());
  await client.connect(transport, { timeout: 3000 });
  const request = (name, args) => client.callTool({
    name, arguments: { description: '验证本地 SSH 工具调用', ...args },
  }, undefined, { timeout: 5000 });
  async function open() {
    const view = await ok(request('ssh_connections', { action: 'open' }));
    const { ownerId } = view;
    assert.match(ownerId, /^own_[A-Za-z0-9_-]{8}$/);
    return { ownerId, view, call: (name, args) => request(name, { ownerId, ...args }) };
  }
  return { client, pid: transport.pid, errors: () => errors, open, request, ...await open() };
}

async function ok(response) {
  const result = await response;
  assert.ok(!result.isError, JSON.stringify(result));
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.ok(!result.content[0].text.includes('"ownerSessionId":'));
  return result.structuredContent;
}

test('MCP isolates owners sharing one stdio process and invalidates only the closed owner', async t => {
  const a = await startMcp(t);
  const { connectionId, jobId } = await ok(a.call('ssh_exec', { host: 'fixture', command: 'printf private' }));
  const b = await a.open();
  assert.notEqual(a.ownerId, b.ownerId);
  assert.deepEqual(b.view.connections, []);
  assert.deepEqual(b.view.jobs, []);
  assert.equal(b.view.quota.used, 0);
  const release = { jobIds: [jobId], confirmDiscard: true };
  for (const [name, args] of [
    ['ssh_connections', { action: 'list' }],
    ['ssh_connections', { action: 'close' }],
    ['ssh_exec', { connectionId, command: 'true' }],
    ['ssh_job_output', { jobId }],
    ['ssh_job_cancel', { jobId }],
    ['ssh_job_release', release],
  ]) {
    // Schema violations may be rejected before the tool handler runs.
    const missing = await a.request(name, args).catch(error => {
      assert.equal(error.code, -32602);
      assert.match(error.message, /ownerId/);
      return null;
    });
    if (missing) assert.equal(missing.isError, true, name);
    if (name !== 'ssh_connections') assert.equal((await b.call(name, args)).isError, true, name);
  }
  const denied = await b.call('ssh_connections', { action: 'disconnect', connectionId });
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent.code, 'SSH_CONNECTION_NOT_FOUND');
  const log = await b.call('ssh_job_output', { jobId });
  assert.equal(log.structuredContent.code, 'SSH_JOB_NOT_FOUND');
  assert.deepEqual(JSON.parse(log.content[0].text), log.structuredContent);
  const other = await ok(b.call('ssh_exec', { host: 'fixture', command: 'printf other' }));
  assert.notEqual(other.connectionId, connectionId);
  const list = { action: 'list' };
  const view = await ok(a.call('ssh_connections', list));
  assert.deepEqual(view.jobs.map(j => j.jobId), [jobId]);
  assert.deepEqual(view.connections.map(c => c.connectionId), [connectionId]);
  assert.equal((await a.call('ssh_connections', { action: 'close' })).isError, true);
  assert.equal((await ok(a.call('ssh_job_output', { jobId }))).stdout, 'private');
  await ok(a.call('ssh_job_release', release));
  await ok(a.call('ssh_connections', { action: 'close' }));
  assert.equal((await a.call('ssh_connections', list)).isError, true);
  assert.equal((await ok(b.call('ssh_job_output', { jobId: other.jobId }))).stdout, 'other');
  const reused = await ok(b.call('ssh_exec', { connectionId: other.connectionId, command: 'true' }));
  assert.equal(reused.connectionReused, true);
  const failure = await b.call('ssh_exec', { host: 'fixture', command: 'exit 7' });
  assert.equal(failure.isError, true);
  const failed = failure.structuredContent;
  assert.deepEqual(JSON.parse(failure.content[0].text), failed);
  const page = await ok(b.call('ssh_job_output', { jobId: failed.jobId }));
  const history = await ok(b.call('ssh_connections', list));
  for (const result of [failed, page, history.jobs.find(j => j.jobId === failed.jobId)]) {
    assert.equal(result.status, 'failed');
    assert.equal(result.exitCode, 7);
  }
  assert.equal(page.outputComplete, true);
  assert.equal(history.quota.failed, 1);
  assert.equal(history.quota.completed, 2);
});

test('MCP flags uncertain execution, not successful job reads or cancellation', async t => {
  const a = await startMcp(t);
  const result = await a.call('ssh_exec', { host: 'fixture', command: 'fixture-close-without-exit' });
  assert.equal(result.isError, true);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  const { jobId, status, retrySafe } = result.structuredContent;
  assert.equal(status, 'unknown');
  assert.equal(retrySafe, false);
  const read = await ok(a.call('ssh_job_output', { jobId }));
  assert.equal(read.status, 'unknown');
  const background = await ok(a.call('ssh_exec', { host: 'fixture', command: 'sleep 2', waitMs: 0 }));
  assert.equal(background.status, 'running');
  const cancelled = await ok(a.call('ssh_job_cancel', { jobId: background.jobId }));
  assert.equal(cancelled.status, 'unknown');
  assert.equal(cancelled.retrySafe, false);
});

test(
  'MCP stdio lists tools, reuses an SSH connection, isolates processes and cleans up on EOF',
  { timeout: 20000 },
  async (t) => {
    for (const flag of ['--version', '--help']) {
      const cli = spawnSync(process.execPath, [entry, flag], { encoding: 'utf8', timeout: 3000 });
      assert.equal(cli.status, 0);
      assert.match(cli.stdout, flag === '--version' ? /^\d+\.\d+\.\d+/ : /SSHTK_MCP_HOSTS/);
    }
    const noAllowlist = spawnSync(process.execPath, [entry], {
      env: { ...process.env, SSHTK_MCP_HOSTS: '' },
      encoding: 'utf8',
      timeout: 3000,
    });
    assert.equal(noAllowlist.status, 1, noAllowlist.error?.message);
    assert.equal(noAllowlist.stdout, '');
    assert.match(noAllowlist.stderr, /Set SSHTK_MCP_HOSTS/);
    const start = (config) => startMcp(t, config);
    {
      const a = await start();
      const { tools } = await a.client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name),
        ['ssh_connections', 'ssh_exec', 'ssh_job_output', 'ssh_job_cancel', 'ssh_job_release'],
      );
      assert.ok(tools.every((t) => t.inputSchema.required.includes('description')));
      assert.deepEqual((await ok(a.call('ssh_connections', { action: 'list' }))).hosts, [
        'fixture',
        'viajump',
      ]);
      await assert.rejects(
        a.client.callTool({ name: 'ssh_connections', arguments: { action: 'list', ownerId: a.ownerId } }),
        /description/,
      );
      await assert.rejects(
        a.call('ssh_connections', { action: 'list', ownerSessionId: 'forged' }),
        /additional properties/,
      );
      const denied = await a.call('ssh_exec', { host: 'hop', command: 'true' });
      assert.equal(denied.isError, true);
      assert.match(denied.structuredContent.message, /not allowed/);
      for (const tool of tools) {
        assert.match(tool.inputSchema.properties.description.description, /same language as your reply/);
        for (const field of ['user', 'port', 'jump'])
          assert.ok(!Object.hasOwn(tool.inputSchema.properties, field));
      }
      await assert.rejects(
        a.call('ssh_exec', { host: 'fixture', command: 'true', port: 1234 }),
        /additional properties/,
      );
      assert.equal((await a.call('ssh_connections', { action: 'list', description: '  ' })).isError, true);
      const first = await ok(a.call('ssh_exec', { host: 'viajump', command: 'printf first', waitMs: 2000 }));
      await new Promise((resolve) => setTimeout(resolve, 200)); // No active tool request during this idle period.
      const next = await ok(
        a.call('ssh_exec', { connectionId: first.connectionId, command: 'printf second', waitMs: 2000 }),
      );
      assert.match(first.connectionId, /^conn_[A-Za-z0-9_-]{8}$/);
      assert.match(first.jobId, /^sshjob_[A-Za-z0-9_-]{8}$/);
      for (const job of [first, next, await ok(a.call('ssh_job_output', { jobId: first.jobId }))]) {
        assert.equal(job.status, 'completed');
        assert.equal(job.exitCode, 0);
        assert.equal(job.outputComplete, true);
        assert.ok(Number.isFinite(job.durationMs) && job.durationMs >= 0);
        for (const key of ['quota', 'timing', 'output', 'stderr', 'nextCursor', 'hasMoreOutput'])
          assert.ok(!Object.hasOwn(job, key), key);
      }
      assert.equal(first.stdout, 'first');
      assert.equal(next.stdout, 'second');
      assert.equal(next.connectionReused, true);
      assert.equal(next.connectionId, first.connectionId);
      assert.equal(next.generation, first.generation);
      const connectionId = first.connectionId;
      await ok(a.call('ssh_connections', { action: 'annotate', connectionId, note: '已完成检查' }));
      const recalled = await ok(a.call('ssh_connections', { action: 'list' }));
      assert.equal(recalled.connections.find(c => c.connectionId === connectionId).note, '已完成检查');
      assert.equal(recalled.jobs.find(j => j.jobId === first.jobId).description, '验证本地 SSH 工具调用');
      const invalid = await a.call('ssh_connections', { action: 'reconnect', host: 'viajump', connectionId });
      assert.equal(invalid.isError, true);
      const afterInvalid = await ok(a.call('ssh_exec', { connectionId, command: 'true' }));
      assert.equal(afterInvalid.connectionReused, true);
      assert.equal(afterInvalid.generation, first.generation);
      const reconnected = await ok(a.call('ssh_connections', { action: 'reconnect', connectionId }));
      assert.equal(reconnected.generation, first.generation + 1);
      assert.equal(reconnected.connectionId, connectionId);
      assert.equal(reconnected.availableChannels, 4);
      const active = await Promise.all(
        Array.from({ length: 4 }, () =>
          ok(a.call('ssh_exec', { connectionId, waitMs: 0, command: 'sleep 1' })),
        ),
      );
      const busy = await a.call('ssh_exec', { connectionId, waitMs: 0, command: 'true' });
      assert.equal(busy.isError, true);
      assert.equal(busy.structuredContent.code, 'SSH_CHANNEL_BUSY');
      assert.equal(busy.structuredContent.executionMayHaveStarted, false);
      assert.equal(busy.structuredContent.retrySafe, true);
      assert.equal(busy.structuredContent.quota.reserved, 0);
      const timeout = await a.call('ssh_exec', { connectionId, queueTimeoutMs: 60, command: 'true' });
      assert.equal(timeout.structuredContent.code, 'SSH_QUEUE_TIMEOUT');
      assert.equal(timeout.structuredContent.quota.used, busy.structuredContent.quota.used);
      const queued = await ok(
        a.call('ssh_exec', { connectionId, queueTimeoutMs: 3000, command: 'printf queued' }),
      );
      assert.equal(queued.stdout, 'queued');
      assert.equal((await ok(a.call('ssh_connections', { action: 'list' }))).quota.reserved, 0);
      assert.equal(active.length, 4);
      const saved = await ok(a.call('ssh_job_output', { jobId: next.jobId, outputMode: 'file' }));
      assert.equal(readFileSync(saved.files.stdout.path, 'utf8'), 'second');
      const runtimeRoot = dirname(saved.files.stdout.path);
      const file = join(root, 'mcp.json');
      writeFileSync(file, JSON.stringify({
        hosts: ['fixture'], sshConfigPath: join(root, 'ssh_config'), maxJobs: 3,
        maxChannelsPerConnection: 2, maxCommandBytes: 524288, maxTotalLogBytes: 2048,
      }));
      const b = await start(file);
      const configured = b.view;
      assert.deepEqual(configured.hosts, ['fixture']);
      assert.equal(configured.quota.limit, 3);
      assert.equal(configured.limits.maxChannelsPerConnection, 2);
      const over = await b.call('ssh_exec', { host: 'fixture', command: 'a'.repeat(524289) });
      assert.equal(over.structuredContent.code, 'SSH_COMMAND_TOO_LARGE');
      assert.equal(over.structuredContent.commandBytes, 524289);
      assert.equal(over.structuredContent.maxCommandBytes, 524288);
      assert.equal(over.structuredContent.executionMayHaveStarted, false);
      assert.equal((await ok(b.call('ssh_connections', { action: 'list' }))).connections.length, 0);
      const isolated = await b.call('ssh_job_output', { jobId: first.jobId });
      assert.equal(isolated.isError, true);
      assert.match(isolated.structuredContent.message, /not found/);
      await ok(a.call('ssh_job_release', { jobIds: [first.jobId], confirmDiscard: true }));
      const job = await ok(
        a.call('ssh_exec', { connectionId: first.connectionId, command: 'sleep 1', waitMs: 0 }),
      );
      const cancelled = await ok(a.call('ssh_job_cancel', { jobId: job.jobId }));
      assert.equal(cancelled.cancelScope, 'channel');
      // Close stdin while a background channel is still active.
      await ok(a.call('ssh_exec', { connectionId: first.connectionId, command: 'sleep 2', waitMs: 0 }));
      await a.client.close();
      assert.equal(existsSync(runtimeRoot), false, a.errors());
      assert.throws(() => process.kill(a.pid, 0), { code: 'ESRCH' });
      assert.equal(a.errors(), '');
      assert.equal((await ok(b.call('ssh_connections', { action: 'list' }))).jobs.length, 0);
      // The JSON escapes make this request larger than the previous 1 MiB frame limit.
      const suffix = 'printf ok';
      const exact = await ok(b.call('ssh_exec', {
        host: 'fixture', command: '\n'.repeat(524288 - suffix.length) + suffix,
      }));
      assert.equal(exact.commandBytes, 524288);
      assert.equal(exact.commandTransport, 'stdin');
      assert.equal(exact.stdout, 'ok', exact.stderr);
      const { quota } = await ok(b.call('ssh_connections', { action: 'list' }));
      assert.equal(quota.usedLogBytes, 2);
      assert.equal(quota.maxTotalLogBytes, 2048);
      const full = await ok(b.call('ssh_exec', { host: 'fixture', command: 'printf %03000d 0' }));
      assert.equal(full.output.stdout.lossReason, 'total-limit');
      assert.equal(full.output.stdout.droppedBytes, 954);
      const refused = await b.call('ssh_job_output', { jobId: full.jobId, outputMode: 'file' });
      assert.equal(refused.structuredContent.code, 'SSH_LOG_QUOTA');
      assert.equal(refused.structuredContent.requiredBytes, 2046);
    }
  },
);
test('Session disposal closes SSH connections and invalidates jobs', async () => {
  const result = await manager.exec('dispose', { host: 'fixture', command: 'sleep 5', waitMs: 0 });
  await manager.disposeSession('dispose');
  assert.throws(() => manager.output('dispose', { jobId: result.jobId }), /MCP session is closed/);
});
