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
const { SshManager, remoteCommand, quote } = await import(pathToFileURL(join(packageRoot, 'src/manager.js')).href);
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
  assert.equal(remoteCommand({ command: 'true', cwd: '/no path', env: { X: 'a b' } }),
    "cd -- '/no path' && { export X='a b'; exec sh -c 'true'; }");
  assert.equal(quote("a'b"), "'a'\\''b'");
  if (!fixtureShell) return;
  const result = spawnSync(
    fixtureShell,
    [
      '-c',
      remoteCommand({ command: 'printf SHOULD_NOT_RUN', cwd: '/sshtk-nonexistent', env: { X: 'value' } }),
    ],
    { encoding: 'utf8' },
  );
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(
    command(fixtureShell, '-c', remoteCommand({ command: 'printf "%s" "$X"', env: { X: "a'b ; $(false)" } })),
    "a'b ; $(false)",
  );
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
  let page = await manager.exec('utf8', {
    host: 'fixture',
    command: `printf '%s' '${expected}'`,
    waitMs: 2000,
    outputLimitBytes: 256,
  });
  let output = page.stdout;
  while (page.hasMoreOutput) {
    assert.equal(page.output.stdout.decodingLossy, false);
    page = manager.output('utf8', { jobId: page.jobId, cursor: page.nextCursor, outputLimitBytes: 256 });
    output += page.stdout;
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
  const end = await manager.jobOutput('utf8', { jobId: split.jobId, cursor: split.nextCursor, waitMs: 2000 });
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
  assert.equal(failed.status, 'completed');
  const explicit = await manager.exec('timing', { host: 'fixture', command: 'exit 255', waitMs: 2000 });
  assert.equal(explicit.status, 'completed');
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
test(
  'MCP stdio lists tools, reuses an SSH connection, isolates processes and cleans up on EOF',
  { timeout: 20000 },
  async () => {
    const entry = join(packageRoot, 'src/server.js');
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
    const clients = [];
    const start = async () => {
      const client = new Client({ name: 'sshtk-integration', version: '1.0.0' });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [entry],
        env: { SSHTK_MCP_HOSTS: 'fixture,viajump', SSHTK_MCP_SSH_CONFIG: join(root, 'ssh_config') },
        stderr: 'pipe',
      });
      let errors = '';
      transport.stderr.on('data', (chunk) => {
        errors += chunk;
      });
      clients.push(client);
      await client.connect(transport, { timeout: 3000 });
      return {
        client,
        pid: transport.pid,
        errors: () => errors,
        call: (name, args) =>
          client.callTool({ name, arguments: { description: '验证本地 SSH 工具调用', ...args } }, undefined, {
            timeout: 5000,
          }),
      };
    };
    const ok = async (response) => {
      const result = await response;
      assert.ok(!result.isError, JSON.stringify(result));
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
      return result.structuredContent;
    };
    try {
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
        a.client.callTool({ name: 'ssh_connections', arguments: { action: 'list' } }),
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
      assert.equal(first.stdout, 'first');
      assert.equal(next.stdout, 'second');
      assert.equal(next.connectionReused, true);
      assert.equal(next.connectionId, first.connectionId);
      assert.equal(next.generation, first.generation);
      const connectionId = first.connectionId;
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
      assert.ok(queued.timing.channelQueueMs > 0);
      assert.equal(queued.quota.reserved, 0);
      assert.equal(active.length, 4);
      const saved = await ok(a.call('ssh_job_output', { jobId: next.jobId, outputMode: 'file' }));
      assert.equal(readFileSync(saved.files.stdout.path, 'utf8'), 'second');
      const runtimeRoot = dirname(saved.files.stdout.path);
      const b = await start();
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
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  },
);
test('Session disposal closes SSH connections and invalidates jobs', async () => {
  const result = await manager.exec('dispose', { host: 'fixture', command: 'sleep 5', waitMs: 0 });
  await manager.disposeSession('dispose');
  assert.throws(() => manager.output('dispose', { jobId: result.jobId }), /MCP session is closed/);
});
