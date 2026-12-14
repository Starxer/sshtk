import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { SshManager, prepareCommand } from '../src/manager.js';
const approved = new Set(['fixture', 'viajump']);
let root, daemon, manager, port;
const command = (...args) => execFileSync(args[0], args.slice(1), { encoding: 'utf8' });
before(async () => {
  assert.ok(existsSync('/usr/sbin/sshd'), 'Integration tests require /usr/sbin/sshd');
  root = mkdtempSync(join(tmpdir(), 'sshtk-test-'));
  port = await new Promise((res) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
  command('ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', join(root, 'host'));
  command('ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', join(root, 'client'));
  writeFileSync(join(root, 'authorized'), readFileSync(join(root, 'client.pub')), { mode: 0o600 });
  writeFileSync(
    join(root, 'known_hosts'),
    `[127.0.0.1]:${port} ${readFileSync(join(root, 'host.pub'), 'utf8')}`,
  );
  writeFileSync(
    join(root, 'sshd_config'),
    `Port ${port}\nListenAddress 127.0.0.1\nHostKey ${root}/host\nPidFile ${root}/pid\nAuthorizedKeysFile ${root}/authorized\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nPermitRootLogin yes\nLogLevel ERROR\n`,
  );
  const validation = spawnSync('/usr/sbin/sshd', ['-t', '-f', join(root, 'sshd_config')], {
    encoding: 'utf8',
  });
  assert.equal(validation.status, 0, validation.stderr);
  daemon = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', join(root, 'sshd_config')], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let errors = '';
  daemon.stderr.on('data', (c) => (errors += c));
  await new Promise((res, rej) => {
    const t = setTimeout(res, 150);
    daemon.once('error', rej);
    daemon.once('exit', () => {
      clearTimeout(t);
      rej(new Error(errors));
    });
  });
  writeFileSync(
    join(root, 'ssh_config'),
    `Host fixture\n HostName 127.0.0.1\n Port ${port}\n User ${userInfo().username}\n IdentityFile ${root}/client\n IdentitiesOnly yes\n UserKnownHostsFile ${root}/known_hosts\nHost hop\n HostName 127.0.0.1\n Port ${port}\n User ${userInfo().username}\n IdentityFile ${root}/client\n IdentitiesOnly yes\n UserKnownHostsFile ${root}/known_hosts\nHost viajump\n HostName 127.0.0.1\n Port ${port}\n User ${userInfo().username}\n IdentityFile ${root}/client\n IdentitiesOnly yes\n UserKnownHostsFile ${root}/known_hosts\n ProxyJump hop\n`,
  );
  manager = new SshManager({
    allowed: approved,
    sshConfigPath: join(root, 'ssh_config'),
    connectTimeoutSeconds: 3,
  });
});
after(async () => {
  await manager?.dispose();
  daemon?.kill('SIGTERM');
  if (root) {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(root.split('/').at(-1).startsWith('sshtk-test-'));
    rmSync(root, { recursive: true, force: true });
  }
});
test('remote cwd failure cannot fall through when env is supplied', () => {
  const result = spawnSync(
    'sh',
    [
      '-c',
      prepareCommand({ command: 'printf SHOULD_NOT_RUN', cwd: '/sshtk-nonexistent', env: { X: 'value' } }).remote,
    ],
    { encoding: 'utf8' },
  );
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(
    command('sh', '-c', prepareCommand({ command: 'printf "%s" "$X"', env: { X: "a'b ; $(false)" } }).remote),
    "a'b ; $(false)",
  );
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
  const another = await manager.exec('two', { host: 'fixture', command: 'printf isolated', waitMs: 1000 });
  assert.notEqual(another.connectionId, first.connectionId);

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

test('SSH2 streams the full script through OpenSSH ProxyJump without leaking stdin', async () => {
  const first = await manager.exec('jump-session', { host: 'viajump', command: 'printf first' });
  const content = `#${'中'.repeat(174700)}\nif read -r line; then exit 42; fi\nprintf '%s' "$X"; exit 7\n`;
  const command = content.padEnd(content.length + 524288 - Buffer.byteLength(content), '\n');
  const result = await manager.exec('jump-session', {
    connectionId: first.connectionId, command, cwd: root, env: { X: "it' s here" },
  });
  assert.equal(result.commandBytes, 524288);
  assert.equal(result.commandTransport, 'stdin');
  assert.equal(result.exitCode, 7, result.stderr);
  assert.equal(result.stdout, "it' s here");
  assert.equal(result.connectionReused, true);
  assert.equal(result.generation, first.generation);
});
