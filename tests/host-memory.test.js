import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const entry = join(process.env.SSHTK_TEST_PACKAGE_DIR || fileURLToPath(new URL('../', import.meta.url)), 'src/server.js');
const available = !!process.getBuiltinModule?.('node:sqlite')?.StatementSync?.prototype.iterate;
const list = { action: 'list' };
const write = (note, expectedRevision = 0) => ({ action: 'annotate', host: 'alpha', note, expectedRevision });

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'sshtk-mcp-memory-'));
  const config = join(root, 'ssh_config');
  const notesDir = join(root, 'notes');
  const clients = new Set();
  const original = 'Host alpha beta\n    HostName localhost\n    User test\n    Port 2222\n';
  writeFileSync(config, original);
  t.after(async () => {
    await Promise.all([...clients].map(c => c.close()));
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('sshtk-mcp-memory-'));
    rmSync(root, { recursive: true, force: true });
  });
  async function start(extra = {}) {
    const file = join(root, `settings-${clients.size}.json`);
    writeFileSync(file, JSON.stringify({ hosts: ['alpha'], sshConfigPath: config, notesDir, ...extra }));
    const client = new Client({ name: 'host-memory-test', version: '1' });
    clients.add(client);
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, '--config', file], stderr: 'pipe' }));
    async function request(args, error = false) {
      const result = await client.callTool({ name: 'ssh_connections', arguments: { description: '核对工作环境', ...args } });
      assert.equal(!!result.isError, error, JSON.stringify(result.structuredContent));
      return result.structuredContent;
    }
    const { ownerId } = await request({ action: 'open' });
    assert.match(ownerId, /^own_[A-Za-z0-9_-]{8}$/);
    const call = (args, error) => request({ ownerId, ...args }, error);
    return { file, call, close: () => client.close() };
  }
  return { config, notesDir, start, original };
}

test('independent MCP clients share only approved notes; stale updates and alias changes cannot overwrite them',
  { skip: !available }, async t => {
    const { config, notesDir, start, original } = setup(t);
    const [a, b] = await Promise.all([start({ hosts: ['alpha', 'beta'] }), start()]);
    assert.equal((await a.call(list)).hostNotes, undefined);
    assert.equal(existsSync(notesDir), false);
    const note = '中😀'.repeat(256);
    assert.deepEqual(await a.call(write(note)), { host: 'alpha', note, revision: 1 });
    await a.call({ ...write('private'), host: 'beta' });
    await b.call({ ...write('denied'), host: 'beta' }, true);
    const view = await b.call(list);
    assert.deepEqual(view.hostNotes, { alpha: { note, revision: 1 } });
    assert.deepEqual(view.connections, []);
    assert.deepEqual(view.jobs, []);
    const conflict = await b.call(write('stale'), true);
    assert.equal(conflict.code, 'HOST_NOTE_CONFLICT');
    assert.deepEqual(conflict.current, view.hostNotes.alpha);
    assert.equal((await b.call(write(note, 1))).revision, 1);
    assert.equal((await b.call(write('', 1))).revision, 2);
    assert.deepEqual((await a.call(list)).hostNotes.alpha, { note: '', revision: 2 });
    await a.call(write('updated', 2));
    await Promise.all([a.close(), b.close()]);
    assert.equal(readFileSync(config, 'utf8'), original);
    const c = await start();
    assert.equal((await c.call(list)).hostNotes.alpha.note, 'updated');
    for (const changed of ['localhost', 'test', '2222']) {
      writeFileSync(config, original.replace(changed, changed === '2222' ? '2223' : 'other'));
      assert.equal((await c.call(list)).hostNotes, undefined);
    }
    writeFileSync(config, original);
    const alternate = join(dirname(config), 'alternate');
    writeFileSync(alternate, original);
    assert.equal((await (await start({ sshConfigPath: alternate })).call(list)).hostNotes, undefined);
    await c.close();
  });

test('MCP rejects invalid notes and destination combinations; disabling host memory prevents file creation', async t => {
  const { start, notesDir } = setup(t);
  const { call } = await start({ hostMemory: false });
  assert.equal((await call(list)).hostMemoryDisabled, true);
  assert.equal((await call(write('disabled'), true)).code, 'HOST_NOTES_DISABLED');
  for (const invalid of [
    { ...write('ok'), connectionId: 'also' }, { ...write('ok'), expectedRevision: undefined },
    { ...write('ok'), host: undefined }, { ...list, note: 'bad' }, { ...list, expectedRevision: 0 },
    { action: 'annotate', connectionId: 'unknown', expectedRevision: 0, note: 'wrong scope' },
    ...[' ', 'line\nbreak', '\u0000', '\ud800', '😀'.repeat(513)].map(note => write(note)),
  ]) {
    try {
      const err = await call(invalid, true);
      assert.notEqual(err.code, 'HOST_NOTES_DISABLED');
    } catch (error) {
      assert.equal(error.code, -32602, error.message); // schema validation happens before dispatch
    }
  }
  assert.equal(existsSync(notesDir), false);
});

test('corrupt notes do not hide job state; offline CLI recovery requires confirmation and invalidates revisions',
  { skip: !available }, async t => {
    const { start, notesDir } = setup(t);
    const a = await start();
    await a.call(write('baseline'));
    await a.close();
    const snapshot = readdirSync(join(notesDir, 'backups')).find(name => name.endsWith('.db'));
    const file = join(notesDir, 'notes.db');
    writeFileSync(file, 'damaged');
    const b = await start();
    const view = await b.call(list);
    assert.ok(view.hostNotesError);
    assert.deepEqual(view.hosts, ['alpha']);
    assert.deepEqual(view.jobs, []);
    await b.close();
    const restore = (...flags) => spawnSync(process.execPath, [entry, 'notes', 'restore', snapshot, ...flags, '--config', a.file], { encoding: 'utf8' });
    assert.notEqual(restore().status, 0);
    assert.equal(readFileSync(file, 'utf8'), 'damaged');
    const result = restore('--confirm');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).restored, snapshot);
    const c = await start();
    assert.equal((await c.call(list)).hostNotes.alpha.note, 'baseline');
    assert.equal((await c.call(write('stale', 1), true)).code, 'HOST_NOTE_CONFLICT');
  });

test('without built-in SQLite the existing list remains usable, writes fail explicitly', { skip: available }, async t => {
  const { start } = setup(t);
  const { call } = await start();
  const view = await call(list);
  assert.deepEqual(view.hosts, ['alpha']);
  assert.equal(view.hostNotesError, 'HOST_NOTES_UNAVAILABLE');
  assert.equal((await call(write('test'), true)).code, 'HOST_NOTES_UNAVAILABLE');
});
