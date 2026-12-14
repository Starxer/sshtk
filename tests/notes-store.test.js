import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const root = process.env.SSHTK_TEST_PACKAGE_DIR || fileURLToPath(new URL('../', import.meta.url));
const store = pathToFileURL(join(root, 'src', 'notes-store.js')).href;
const { readNotes, writeNote, restoreNotes } = await import(store);
const sqlite = process.getBuiltinModule?.('node:sqlite');
const supported = !!sqlite?.StatementSync?.prototype.iterate;
const sqliteTest = supported ? test : test.skip;
const key = 'a'.repeat(64);
const other = 'b'.repeat(64);

function fixture(t) {
  const parent = mkdtempSync(join(tmpdir(), 'sshtk notes-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dir = join(parent, '私有');
  const backups = join(dir, 'backups');
  return { dir, file: join(dir, 'notes.db'), backups, today: () => readdirSync(backups).sort().at(-1) };
}

test('unsupported runtime reports unavailable without touching storage', { skip: supported }, t => {
  const { dir } = fixture(t);
  assert.throws(() => readNotes(dir, [key]), { code: 'HOST_NOTES_UNAVAILABLE' });
  assert.throws(() => writeNote(dir, key, 'x', 0), { code: 'HOST_NOTES_UNAVAILABLE' });
  assert.ok(!existsSync(dir));
});

sqliteTest('private lazy storage, scoped reads, Unicode, conflicts and tombstones', t => {
  const { dir, backups, file, today } = fixture(t);
  assert.deepEqual(readNotes(dir, [key]), {});
  for (const note of ['  ', '😀'.repeat(513), null]) assert.throws(() => writeNote(dir, key, note, 0));
  assert.throws(() => writeNote(dir, 'bad', 'x', 0));
  assert.ok(!existsSync(dir));
  const note = '中\0' + '😀'.repeat(510);
  const current = { note, revision: 1 };
  assert.deepEqual(writeNote(dir, key, note, 0), current);
  assert.deepEqual(writeNote(dir, key, note, 1), current);
  assert.throws(() => writeNote(dir, key, note, 0), { code: 'HOST_NOTE_CONFLICT', current });
  assert.deepEqual(readNotes(dir, [other]), {});
  assert.deepEqual(writeNote(dir, key, '', 1), { note: '', revision: 2 });
  assert.deepEqual(readNotes(dir, [key]), { [key]: { note: '', revision: 2 } });
  assert.throws(() => writeNote(dir, key, 'old', 0), { code: 'HOST_NOTE_CONFLICT' });
  if (process.getuid) {
    for (const path of [dir, file, backups, join(backups, today())]) assert.equal(statSync(path).mode & 0o077, 0);
    chmodSync(file, 0o644);
    assert.throws(() => readNotes(dir, [key]), { code: 'HOST_NOTES_INVALID' });
  }
});

async function race(dir, revision, notes) {
  const code = `import { writeNote } from ${JSON.stringify(store)};
    const [,dir,key,note,revision] = process.argv;
    try { console.log(JSON.stringify(writeNote(dir,key,note,Number(revision)))); }
    catch (e) { console.log(JSON.stringify({code:e.code,current:e.current})); }`;
  const results = await Promise.all(notes.map(async note => {
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--input-type=module', '-e', code, dir, key, note, String(revision)]);
    return JSON.parse(stdout);
  }));
  const winner = readNotes(dir, [key])[key];
  assert.equal(winner.revision, revision + 1);
  assert.equal(results.filter(row => !row.code).length, 1);
  for (const row of results) assert.deepEqual(row, row.code ? { code: 'HOST_NOTE_CONFLICT', current: winner } : winner);
  return winner;
}

sqliteTest('independent processes race to initialize, snapshot and update', async t => {
  const { dir, backups, today } = fixture(t);
  const winner = await race(dir, 0, ['one', 'two', 'three', 'four']);
  assert.equal(readdirSync(backups).length, 1);
  renameSync(join(backups, today()), join(backups, 'notes-2000-01-01.db'));
  await race(dir, 1, ['', 'next']);
  assert.equal(readdirSync(backups).length, 2);
  restoreNotes(dir, today());
  assert.equal(readNotes(dir, [key])[key].note, winner.note);
});

sqliteTest('daily backup precedes real changes, rotates only on success, survives failed validation', t => {
  const { dir, backups, today } = fixture(t);
  writeNote(dir, key, 'baseline', 0);
  const target = join(backups, today());
  writeNote(dir, key, 'second', 1);
  for (let day = 1; day <= 7; day++) copyFileSync(target, join(backups, `notes-2000-01-0${day}.db`));
  writeFileSync(target, 'damaged');
  const result = writeNote(dir, key, 'third', 2);
  assert.equal(result.revision, 3);
  assert.ok(result.backupWarning);
  assert.equal(readdirSync(backups).length, 8);
  assert.equal(readFileSync(target, 'utf8'), 'damaged');
  assert.throws(() => restoreNotes(dir, today()));
  assert.throws(() => restoreNotes(dir, `../${today()}`));
  assert.throws(() => restoreNotes(dir, `..\\${today()}`));
  assert.equal(readNotes(dir, [key])[key].note, 'third');
  renameSync(target, join(dir, 'broken'));
  writeNote(dir, key, 'third', 3);
  assert.ok(!existsSync(target));
  assert.deepEqual(writeNote(dir, key, 'fourth', 3), { note: 'fourth', revision: 4 });
  assert.equal(readdirSync(backups).length, 7);
  assert.ok(!existsSync(join(backups, 'notes-2000-01-01.db')));
  restoreNotes(dir, today());
  assert.equal(readNotes(dir, [key])[key].note, 'third');
});

sqliteTest('missing and corrupt databases require offline restore; preserve journals and fence stale writers', t => {
  const { dir, backups, file, today } = fixture(t);
  writeNote(dir, key, 'baseline', 0);
  writeNote(dir, key, 'later', 1);
  const original = readFileSync(join(backups, today()));
  renameSync(file, join(dir, 'lost'));
  const unavailable = { code: 'HOST_NOTES_RECOVERY_REQUIRED' };
  assert.throws(() => readNotes(dir, [key]), unavailable);
  assert.throws(() => writeNote(dir, key, 'replacement', 0), unavailable);
  assert.ok(!existsSync(file));
  writeFileSync(file, 'corrupt', { mode: 0o600 });
  assert.throws(() => writeNote(dir, key, 'replacement', 0), unavailable);
  for (const suffix of ['-journal', '-wal', '-shm']) writeFileSync(file + suffix, suffix, { mode: 0o600 });
  const { preserved } = restoreNotes(dir, today());
  assert.equal(readFileSync(join(preserved, 'notes.db'), 'utf8'), 'corrupt');
  for (const suffix of ['-journal', '-wal', '-shm']) assert.equal(readFileSync(join(preserved, 'notes.db' + suffix), 'utf8'), suffix);
  const current = readNotes(dir, [key])[key];
  assert.equal(current.note, 'baseline');
  assert.ok(Number.isSafeInteger(current.revision));
  for (const rev of [0, 1, 2]) assert.throws(() => writeNote(dir, key, 'stale', rev), { code: 'HOST_NOTE_CONFLICT', current });
  assert.equal(writeNote(dir, key, 'fresh', current.revision).revision, current.revision + 1);
  restoreNotes(dir, today());
  assert.throws(() => writeNote(dir, key, 'stale', current.revision), { code: 'HOST_NOTE_CONFLICT' });
  assert.deepEqual(readFileSync(join(backups, today())), original);
});

sqliteTest('interruption before commit rolls back; full backup disk does not undo a committed note', async t => {
  const { dir, backups, today } = fixture(t);
  writeNote(dir, key, 'baseline', 0);
  const old = join(backups, 'notes-2000-01-01.db');
  renameSync(join(backups, today()), old);
  const code = `import { writeNote } from ${JSON.stringify(store)};
    import { DatabaseSync } from 'node:sqlite';
    const { exec, prepare } = DatabaseSync.prototype;
    DatabaseSync.prototype.prepare = function(sql) {
      if (sql.startsWith('VACUUM INTO')) throw Object.assign(new Error('disk full'), { errcode: 13 });
      return prepare.call(this, sql);
    };
    DatabaseSync.prototype.exec = function(sql) {
      if (sql === 'COMMIT' && process.argv[3] === 'interrupt') process.exit(77);
      return exec.call(this, sql);
    };
    console.log(JSON.stringify(writeNote(process.argv[1], process.argv[2], 'new', 1)));`;
  const run = mode => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code, dir, key, mode]);
  await assert.rejects(run('interrupt'), { code: 77 });
  assert.deepEqual(readNotes(dir, [key])[key], { note: 'baseline', revision: 1 });
  const { stdout } = await run('commit');
  assert.ok(JSON.parse(stdout).backupWarning);
  assert.deepEqual(readNotes(dir, [key])[key], { note: 'new', revision: 2 });
  assert.deepEqual(readdirSync(backups), ['notes-2000-01-01.db']);
});

sqliteTest('unknown schema versions and malformed snapshots are not modified or installed', t => {
  const { dir, backups, file, today } = fixture(t);
  writeNote(dir, key, 'original', 0);
  const db = new sqlite.DatabaseSync(file);
  db.exec('PRAGMA user_version=99');
  db.close();
  const before = readFileSync(file);
  assert.throws(() => readNotes(dir, [key]), { code: 'HOST_NOTES_UNAVAILABLE' });
  assert.throws(() => writeNote(dir, key, 'new', 1), { code: 'HOST_NOTES_UNAVAILABLE' });
  const snapshot = new sqlite.DatabaseSync(join(backups, today()));
  snapshot.exec('CREATE TABLE unexpected(x)');
  snapshot.close();
  assert.throws(() => restoreNotes(dir, today()), { code: 'HOST_NOTES_INVALID' });
  assert.deepEqual(readFileSync(file), before);
});
