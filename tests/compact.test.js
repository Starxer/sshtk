import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { join } from 'node:path';
const root = process.env.SSHTK_TEST_PACKAGE_DIR || fileURLToPath(new URL('../', import.meta.url));
const { compactResult } = await import(pathToFileURL(join(root, 'src/compact.js')));
const { Owners, uniqueId } = await import(pathToFileURL(join(root, 'src/owners.js')));

const complete = {
  status: 'completed', durationMs: 3600123.78, stdout: 'ok', stderr: '', exitCode: 0,
  outputComplete: true, hasMoreOutput: false, nextCursor: { stdout: 2, stderr: 0 },
  output: { stdout: { droppedBytes: 0 }, stderr: { droppedBytes: 0 } },
  timing: { connectionMs: 2.7, remoteStartConfirmed: true, channelCloseAfterCancelMs: null },
  quota: { low: false, remainingLogBytes: 1024 }, retrySafe: false, executionMayHaveStarted: true,
};
const response = fields => compactResult('ssh_job_output', { ...complete, ...fields });

test('compact pages retain cursors, loss, snapshots, warnings and nonzero exits', () => {
  const normal = response({ status: 'failed', exitCode: 255, stderr: 'warning' });
  assert.equal(normal.durationMs, 3600124);
  assert.equal(normal.status, 'failed');
  assert.equal(normal.exitCode, 255);
  assert.equal(normal.stderr, 'warning');
  assert.equal(normal.quota, undefined);
  for (const fields of [
    { status: 'running', outputComplete: false },
    { hasMoreOutput: true, outputComplete: false },
    { files: { stdout: { bytes: 2 } } },
    { output: { stdout: { decodingLossy: true } } },
    { outputComplete: false, logLimitReached: true, output: { stderr: { droppedBytes: 2, lossReason: 'EIO' } } },
  ]) {
    const page = response(fields);
    assert.deepEqual(page.nextCursor, complete.nextCursor);
    for (const [key, value] of Object.entries(fields)) assert.deepEqual(page[key], value);
  }
  assert.equal(response({ quota: { low: true, warning: 'low' } }).quota.warning, 'low');
  assert.equal(response({ quota: { remainingLogBytes: 0 } }).quota.remainingLogBytes, 0);
});

test('unknown and cancelled outcomes preserve original safety evidence without mutating source', () => {
  for (const cancelReason of [null, 'timeout']) {
    const data = { ...complete, outputComplete: false, status: 'unknown', exitCode: null,
      cancelReason, remoteTerminationVerified: null, cancellationConfirmed: false };
    const out = compactResult('ssh_job_cancel', data);
    assert.deepEqual(out, { ...data, durationMs: 3600124, timing: { ...complete.timing, connectionMs: 3 } });
    assert.equal(data.timing.connectionMs, 2.7);
  }
});

test('owner admission, in-flight calls, idle cleanup and retained jobs', async t => {
  const m = { connections: new Map(), reservations: new Map(), jobs: new Map(), closedSessions: new Set(),
    assertOwner() {}, async disposeSession(id) { this.closedSessions.add(id); } };
  const owners = new Owners(m, { maxOwners: 1 });
  t.after(() => owners.dispose());
  const id = owners.open();
  assert.throws(() => owners.open(), { code: 'SSH_OWNER_LIMIT' });
  owners.idleMs = 0;
  await owners.use(id, async () => {
    owners.sweep();
    await assert.rejects(owners.close(id), { code: 'SSH_OWNER_BUSY' });
  });
  m.jobs.set('job', { owner: id });
  owners.sweep();
  await assert.rejects(owners.close(id), { code: 'SSH_OWNER_HAS_JOBS' });
  m.jobs.clear();
  owners.sweep();
  await assert.rejects(owners.use(id, () => {}), { code: 'SSH_OWNER_INVALID' });
  assert.match(owners.open(), /^own_[\w-]{8}$/);
  let attempts = 0;
  assert.match(uniqueId('conn', () => ++attempts === 1), /^conn_[\w-]{8}$/);
  assert.equal(attempts, 2);
});
