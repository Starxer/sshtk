import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startSshFixture } from './ssh-fixture.js';

const packageRoot = process.env.SSHTK_TEST_PACKAGE_DIR || fileURLToPath(new URL('../', import.meta.url));
const { SshManager, quote } = await import(pathToFileURL(join(packageRoot, 'src/manager.js')).href);

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'sshtk-notes-'));
  let fixture, manager;
  t.after(async () => {
    await manager?.dispose();
    await fixture?.close();
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('sshtk-notes-'));
    rmSync(root, { recursive: true, force: true });
  });
  fixture = await startSshFixture(root, quote);
  manager = new SshManager({
    allowed: new Set(['fixture']),
    sshConfigPath: join(root, 'ssh_config'),
    maxChannelsPerConnection: 1,
  });
  return manager;
}

test('connection notes follow the owner and ID, not the alias or transport', async (t) => {
  const m = await setup(t);
  const host = 'fixture';
  const note = '进'.repeat(511) + '🌱';
  const { c } = await m.connect('a', { host, note });
  const connectionId = c.id;
  assert.equal(m.view(c).note, note);
  for (const target of [{ host }, { connectionId }]) {
    const reused = await m.connect('a', { ...target, note: 'ignored' });
    assert.equal(reused.reused, true);
    assert.equal(m.view(reused.c).note, note);
  }
  const other = await m.connect('b', { host });
  assert.notEqual(other.c.id, connectionId);
  assert.ok(!('note' in m.list('b').connections[0]));
  assert.throws(() => m.annotateConnection('b', connectionId, 'wrong'), /not found/);
  assert.throws(() => m.annotateConnection('a', 'unknown', 'wrong'), /not found/);
  assert.equal(m.list('a').connections[0].note, note);
  const before = m.view(c);
  const updated = m.annotateConnection('a', connectionId, '下一步');
  assert.deepEqual(updated, { ...before, note: '下一步' });
  const next = await m.reconnect('a', connectionId);
  assert.equal(next.generation, before.generation + 1);
  assert.equal(next.note, updated.note);
  assert.ok(!('note' in m.annotateConnection('a', connectionId, '')));
  assert.ok(!('note' in m.list('a').connections[0]));
  m.annotateConnection('a', connectionId, '临时');
  const closing = m.disconnect('a', connectionId);
  assert.throws(() => m.annotateConnection('a', connectionId, 'late'), /closing/);
  assert.ok(!('note' in await closing));
  assert.throws(() => m.annotateConnection('a', connectionId, 'late'), /not found/);
  assert.deepEqual(m.list('a').connections, []);
  const fresh = await m.connect('a', { host });
  assert.notEqual(fresh.c.id, connectionId);
  assert.ok(!('note' in m.view(fresh.c)));
});

test('list links progress to bounded job descriptions until release', async (t) => {
  const m = await setup(t);
  const description = '中'.repeat(255) + '🚀';
  const { connectionId, jobId } = await m.exec('a', {
    host: 'fixture', command: 'sleep 2', description: description + '尾', waitMs: 0,
  });
  const before = m.list('a');
  assert.ok(!('note' in before.connections[0]));
  assert.equal(before.connections[0].availableChannels, 0);
  const note = '正在检查';
  m.annotateConnection('a', connectionId, note);
  assert.deepEqual(m.list('a'), { ...before, connections: [{ ...before.connections[0], note }] });
  assert.deepEqual(m.list('b').jobs, []);
  await m.jobOutput('a', { jobId, description: 'read' });
  await m.cancel('a', jobId);
  const result = await m.exec('a', { connectionId, command: 'printf done', description });
  assert.equal(result.stdout, 'done');
  const { connections, jobs } = m.list('a');
  assert.equal(connections[0].note, note);
  assert.equal(jobs[0].connectionId, connections[0].connectionId);
  assert.equal(jobs[0].description, description);
  assert.equal(jobs[0].descriptionTruncated, true);
  assert.equal(jobs[1].description, description);
  assert.ok(!('descriptionTruncated' in jobs[1]));
  assert.ok(!JSON.stringify(jobs).includes('printf done'));
  await m.disconnect('a', connectionId);
  assert.deepEqual(m.list('a').jobs, jobs);
  m.releaseJobs('a', { jobIds: [jobId, result.jobId], confirmDiscard: true });
  assert.deepEqual(m.list('a').jobs, []);
});
