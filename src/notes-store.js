import { randomInt, randomUUID } from 'node:crypto';
import {
  closeSync, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, unlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';

const schema = 'CREATE TABLE notes (key TEXT PRIMARY KEY, note TEXT NOT NULL, revision INTEGER NOT NULL) STRICT, WITHOUT ROWID';
const daily = /^notes-\d{4}-\d{2}-\d{2}\.db$/;
const sidecars = ['-journal', '-wal', '-shm'];
const invalid = 'HOST_NOTES_INVALID';
const recovery = 'HOST_NOTES_RECOVERY_REQUIRED';

function fail(code, message, current) {
  throw Object.assign(new Error(message), { code, current });
}

function privatePath(path, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!(directory ? stat.isDirectory() : stat.isFile()) ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    fail(invalid, 'Host notes require private, owner-only directories and regular files.');
  }
  return true;
}

function directory(dir, create) {
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return privatePath(dir, true);
}

function operation(dir, fn) {
  if (!isAbsolute(dir)) fail(invalid, 'Expected an absolute host notes directory.');
  const sqlite = process.getBuiltinModule?.('node:sqlite');
  if (!sqlite?.DatabaseSync || !sqlite.StatementSync?.prototype.iterate) {
    fail('HOST_NOTES_UNAVAILABLE', 'Host notes require node:sqlite (Node.js 22.13+).');
  }
  try {
    return fn(join(dir, 'notes.db'), join(dir, 'backups'));
  } catch (err) {
    if (err.code?.startsWith('HOST_NOTE')) throw err;
    if ([5, 6].includes(err.errcode & 255)) fail('HOST_NOTES_BUSY', 'Host notes database is busy.');
    if ([11, 26].includes(err.errcode & 255)) fail(recovery, 'Damaged host notes database. Restore offline.');
    fail('HOST_NOTES_UNAVAILABLE', 'Cannot access host notes storage. Check permissions and available space.');
  }
}

function database(file, readOnly, fn) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
    return fn(db);
  } finally {
    db.close(); // Also rolls back any uncommitted transaction.
  }
}

function check(db, full = false) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version !== 1) fail('HOST_NOTES_UNAVAILABLE', `Unsupported host notes schema version: ${version}.`);
  const objects = db.prepare('SELECT sql FROM sqlite_schema').all();
  if (objects.length !== 1 || objects[0].sql !== schema) fail(invalid, 'Invalid host notes schema.');
  if (full) {
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') fail(recovery, 'Damaged snapshot.');
    for (const row of db.prepare('SELECT key, CAST(note AS BLOB) AS bytes, revision FROM notes').iterate()) {
      validateKey(row.key);
      record(row);
    }
  }
}

function validateKey(key) {
  if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) fail(invalid, 'Invalid host notes key.');
}

function validateNote(note) {
  if (typeof note !== 'string' || !note.isWellFormed() || (note && !note.trim()) || [...note].length > 512) {
    fail(invalid, 'Expected an empty note or up to 512 Unicode code points with non-whitespace content.');
  }
}

function record({ bytes, revision }) {
  // node:sqlite can truncate TEXT results at embedded NULs.
  const note = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  validateNote(note);
  if (!Number.isSafeInteger(revision) || revision < 1) fail(invalid, 'Invalid host note revision.');
  return { note, revision };
}

function lookup(db) {
  const query = db.prepare('SELECT CAST(note AS BLOB) AS bytes, revision FROM notes WHERE key=?');
  return key => {
    const row = query.get(key);
    return row && record(row);
  };
}

// Pre-create with mode 0600: VACUUM INTO otherwise uses the process umask.
function temporary(dir, fn) {
  const file = join(dir, `.${randomUUID()}.tmp`);
  closeSync(openSync(file, 'wx', 0o600));
  try {
    return fn(file);
  } finally {
    try { unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
}

function publish(temp, file) {
  try { linkSync(temp, file); } catch (err) { if (err.code !== 'EEXIST') throw err; }
}

function snapshots(dir) {
  return readdirSync(dir).filter(name => daily.test(name)).sort();
}

function ready(file, backups, create) {
  if (privatePath(file)) {
    for (const suffix of sidecars) privatePath(file + suffix);
    return true;
  }
  const orphaned = sidecars.some(suffix => privatePath(file + suffix));
  const saved = directory(backups, false) && snapshots(backups).length;
  if (orphaned || saved) {
    if (privatePath(file)) return true; // Concurrent initialization completed.
    fail(recovery, 'Host notes database is missing. Restore offline.');
  }
  if (!create) return false;
  // Publish a complete schema without ever treating an existing empty file as new.
  temporary(dirname(file), temp => {
    database(temp, false, db => db.exec(`${schema}; PRAGMA user_version=1`));
    publish(temp, file);
  });
  return privatePath(file);
}

export function readNotes(dir, keys) {
  return operation(dir, (file, backups) => {
    keys.forEach(validateKey);
    if (!directory(dir, false) || !ready(file, backups, false)) return {};
    return database(file, true, db => {
      db.exec('BEGIN');
      check(db);
      const get = lookup(db);
      const result = {};
      for (const key of keys) {
        const row = get(key);
        if (row) result[key] = row;
      }
      return result;
    });
  });
}

function snapshot(file, backups) {
  try {
    directory(backups, true);
    const name = `notes-${new Date().toISOString().slice(0, 10)}.db`;
    const target = join(backups, name);
    if (sidecars.some(suffix => privatePath(target + suffix))) fail(invalid, 'Unexpected snapshot journal.');
    if (privatePath(target)) return database(target, true, db => check(db, true));
    temporary(backups, temp => {
      database(file, true, db => db.prepare('VACUUM INTO ?').run(temp));
      database(temp, true, db => check(db, true));
      publish(temp, target);
    });
    for (const old of snapshots(backups).slice(0, -7)) {
      try { unlinkSync(join(backups, old)); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
  } catch {
    return 'Host note committed, but daily backup or rotation failed. Check backups and available space.';
  }
}

export function writeNote(dir, key, note, expectedRevision) {
  return operation(dir, (file, backups) => {
    validateKey(key);
    validateNote(note);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) fail(invalid, 'Invalid expected revision.');
    if (!directory(dir, !!note && !expectedRevision) || !ready(file, backups, !!note && !expectedRevision)) {
      const empty = { note: '', revision: 0 };
      if (expectedRevision) fail('HOST_NOTE_CONFLICT', 'Host note revision changed.', empty);
      return empty;
    }
    return database(file, false, db => {
      // Reserve the writer slot through backup and commit. A second connection
      // can still read the committed state for VACUUM INTO in rollback mode.
      db.exec('BEGIN IMMEDIATE');
      check(db);
      const current = lookup(db)(key) ?? { note: '', revision: 0 };
      if (expectedRevision !== current.revision) fail('HOST_NOTE_CONFLICT', 'Host note revision changed.', current);
      if (note === current.note) return current;
      const revision = current.revision + 1;
      if (!Number.isSafeInteger(revision)) fail(invalid, 'Host note revision exhausted.');
      const first = !db.prepare('SELECT 1 FROM notes LIMIT 1').get();
      let warning;
      if (!first) warning = snapshot(file, backups);
      db.prepare(`INSERT INTO notes VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET note=excluded.note, revision=excluded.revision`).run(key, note, revision);
      db.exec('COMMIT');
      if (first) warning = snapshot(file, backups);
      return warning ? { note, revision, backupWarning: warning } : { note, revision };
    });
  });
}

// Offline only. Never open the damaged database or let SQLite recover its journal.
export function restoreNotes(dir, snapshotName) {
  return operation(dir, (file, backups) => {
    if (typeof snapshotName !== 'string' || !daily.test(snapshotName) ||
        !directory(dir, false) || !directory(backups, false)) fail(invalid, 'Invalid snapshot name or directory.');
    const source = join(backups, snapshotName);
    if (!privatePath(source) || sidecars.some(suffix => privatePath(source + suffix))) {
      fail(invalid, 'Expected a standalone host notes snapshot.');
    }
    return temporary(dir, temp => {
      copyFileSync(source, temp); // Closed, immutable snapshot only; validate the staged copy.
      database(temp, false, db => {
        check(db, true);
        // Keep ample headroom for increments; never reuse a revision from this snapshot.
        const used = db.prepare('SELECT 1 FROM notes WHERE revision = ? LIMIT 1');
        let generation;
        do { generation = randomInt(2 ** 47, 2 ** 48); } while (used.get(generation));
        db.prepare('UPDATE notes SET revision = ?').run(generation);
        check(db, true);
      });
      const existing = [...sidecars, ''].map(suffix => file + suffix).filter(path => privatePath(path));
      const preserved = existing.length ? mkdtempSync(join(dir, 'notes-recovery-')) : null;
      const moved = [];
      try {
        for (const path of existing) {
          const saved = join(preserved, basename(path));
          renameSync(path, saved);
          moved.push([path, saved]);
        }
        renameSync(temp, file);
      } catch (err) {
        for (const [path, saved] of moved.reverse()) renameSync(saved, path);
        throw err;
      }
      return { restored: snapshotName, preserved };
    });
  });
}
