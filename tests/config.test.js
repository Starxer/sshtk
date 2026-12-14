import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import ssh2 from 'ssh2';
import { knownHostVerifier } from '../src/ssh-known-hosts.js';
import { discoverAliases, resolveHost } from '../src/ssh-config.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sshtk config 测试-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('literal aliases, quoted Include paths, negation and first-value precedence', (t) => {
  const dir = fixture(t);
  const file = join(dir, 'config');
  writeFileSync(join(dir, 'dev.conf'), [
    'Host dev staging',
    '  HostName %h.internal',
    '  Port=2222',
    '  User ops',
    '  ProxyJump a,b',
    '  IdentityAgent none',
    '  IdentityFile "' + join(dir, '%n key') + '"',
    '  IdentitiesOnly yes',
  ].join('\r\n'));
  writeFileSync(file, [
    'Include "' + join(dir, '*.conf') + '"',
    'Host * !dev',
    '  HostKeyAlias alternate',
    'Host *',
    '  Port 22',
    '  User fallback',
  ].join('\r\n'));
  assert.deepEqual(discoverAliases(file), ['dev', 'staging']);
  const dev = resolveHost('dev', file);
  assert.equal(dev.host, 'dev.internal');
  assert.equal(dev.knownHost, '[dev.internal]:2222');
  assert.equal(dev.username, 'ops');
  assert.equal(dev.jump, 'a,b');
  assert.equal(dev.agent, undefined);
  assert.equal(dev.identitiesOnly, true);
  assert.deepEqual(dev.identityFiles, [join(dir, 'dev key')]);
  assert.equal(resolveHost('staging', file).knownHost, 'alternate');
});

test('unsupported routes, recursive Includes and invalid ports fail explicitly', (t) => {
  const file = join(fixture(t), 'config');
  for (const [line, message] of [
    ['ProxyCommand example', /ProxyCommand/i],
    ['Match exec example', /Match/i],
    ['Port 65536', /port/i],
    ['Include "' + file + '"', /recursive/i],
  ]) {
    writeFileSync(file, 'Host dev\n  ' + line);
    assert.throws(() => resolveHost('dev', file), message);
  }
});

test('hashed known_hosts pins the port and key and respects revocation', (t) => {
  const file = join(fixture(t), 'known_hosts');
  const host = '[example.test]:2222';
  const salt = randomBytes(20);
  const digest = createHmac('sha1', salt).update(host).digest('base64');
  const pattern = '|1|' + salt.toString('base64') + '|' + digest;
  const pair = ssh2.utils.generateKeyPairSync('ed25519');
  const raw = Buffer.from(pair.public.split(' ')[1], 'base64');
  const key = raw.toString('base64');
  const check = (knownHost) => knownHostVerifier({ knownHost, knownHosts: [file] }).verify;
  assert.equal(check(host)(raw), false);
  const entry = pattern + ' ssh-ed25519 ' + key;
  writeFileSync(file, entry);
  assert.equal(check(host)(raw), true);
  const filtered = knownHostVerifier({
    knownHost: host, knownHosts: [file], hostKeyAlgorithms: '-ssh-ed*,rsa-*',
  });
  assert.ok(filtered.algorithms.every((name) => name.startsWith('ecdsa-')));
  assert.equal(check('example.test')(raw), false);
  assert.equal(check(host)(Buffer.concat([raw, Buffer.from('x')])), false);
  writeFileSync(file, entry + '\n@revoked * ssh-ed25519 ' + key);
  assert.equal(check(host)(raw), false);
});
