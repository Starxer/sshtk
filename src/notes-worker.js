import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { discoverAliases, resolveHost } from './ssh-config.js';
import { readNotes, writeNote } from './notes-store.js';

const { dir, configPath } = workerData;

function identity(alias) {
  const { host, port, username } = resolveHost(alias, configPath);
  let path;
  try {
    path = realpathSync(configPath ?? join(homedir(), '.ssh', 'config'));
  } catch (error) {
    if (configPath || error.code !== 'ENOENT') throw error;
    path = join(homedir(), '.ssh', 'config'); // system-only configuration
  }
  return createHash('sha256').update(JSON.stringify([path, alias, host, port, username])).digest('hex');
}

function list(hosts) {
  const keys = new Map();
  const unresolved = [];
  for (const host of hosts) {
    try { keys.set(identity(host), host); }
    catch { unresolved.push(host); }
  }
  const rows = readNotes(dir, [...keys.keys()]);
  const entries = [...keys].filter(([key]) => rows[key]).map(([key, alias]) => [alias, rows[key]]);
  return {
    ...(entries.length && { hostNotes: Object.fromEntries(entries) }),
    ...(unresolved.length && { unresolvedNoteHosts: unresolved }),
  };
}

parentPort.on('message', ({ close, id, hosts, host, note, expectedRevision }) => {
  if (close) return parentPort.close();
  try {
    if (!hosts && !discoverAliases(configPath).includes(host)) throw new Error('Alias no longer configured');
    const result = hosts ? list(hosts) : { host, ...writeNote(dir, identity(host), note, expectedRevision) };
    parentPort.postMessage({ id, result });
  } catch (error) {
    const known = /^HOST_NOTES?_[A-Z_]+$/.test(error.code);
    parentPort.postMessage({ id, error: {
      code: known ? error.code : 'HOST_NOTES_UNAVAILABLE',
      message: known ? error.message : 'Host memory unavailable; check Node SQLite support and local configuration',
      ...(error.code === 'HOST_NOTE_CONFLICT' && { current: error.current }),
    } });
  }
});
