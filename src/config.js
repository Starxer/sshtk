import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export function notesDirectory(config) {
  const { hostMemory = true, notesDir = join(homedir(), '.sshtk') } = config;
  if (typeof hostMemory !== 'boolean') throw new Error('hostMemory must be boolean');
  if (typeof notesDir !== 'string' || !isAbsolute(notesDir) || notesDir.includes('\0'))
    throw new Error('notesDir must be an absolute path');
  return hostMemory ? resolve(notesDir) : null;
}

const MiB = 1024 * 1024;
// [default, minimum, maximum]. These values apply per server process.
const ranges = {
  maxConnections: [16, 1, 128],
  maxChannelsPerConnection: [4, 1, 64],
  maxJobs: [128, 1, 4096],
  maxLogBytesPerStream: [16 * MiB, 1024, 1024 * MiB],
  maxTotalLogBytes: [1024 * MiB, 1024, 1024 * 1024 * MiB],
  maxCommandBytes: [512 * 1024, 1, MiB],
  connectTimeoutSeconds: [30, 1, 300],
};

export function limits(config) {
  const result = {};
  for (const [name, [fallback, min, max]] of Object.entries(ranges)) {
    const value = config[name] === undefined ? fallback : config[name];
    if (!Number.isSafeInteger(value) || value < min || value > max)
      throw new Error(`${name} must be an integer between ${min} and ${max}`);
    result[name] = value;
  }
  return result;
}

// No implicit project-directory lookup: only the launcher can select a policy.
export function localConfig(env, file = env.SSHTK_MCP_CONFIG) {
  let config = {};
  if (file !== undefined) {
    if (!isAbsolute(file)) throw new Error('MCP config must be an absolute path');
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 65536) throw new Error('MCP config must be a regular file of at most 64 KiB');
    const bytes = readFileSync(file);
    if (bytes.length > 65536) throw new Error('MCP config exceeds 64 KiB');
    try {
      config = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw new Error('Invalid MCP config JSON');
    }
    if (!config || typeof config !== 'object' || Array.isArray(config))
      throw new Error('MCP config must be an object');
    for (const key of Object.keys(config)) {
      if (!Object.hasOwn(ranges, key) && !['hosts', 'sshConfigPath', 'hostMemory', 'notesDir'].includes(key))
        throw new Error(`Unknown MCP config option: ${key}`);
    }
  }
  const hosts =
    env.SSHTK_MCP_HOSTS !== undefined
      ? env.SSHTK_MCP_HOSTS.split(',').map((host) => host.trim()).filter(Boolean)
      : config.hosts;
  if (
    !Array.isArray(hosts) ||
    !hosts.length ||
    hosts.some((host) => typeof host !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(host))
  )
    throw new Error('Set SSHTK_MCP_HOSTS or config.hosts to approved literal SSH aliases');
  const sshConfigPath = env.SSHTK_MCP_SSH_CONFIG || config.sshConfigPath;
  if (sshConfigPath !== undefined && (typeof sshConfigPath !== 'string' || !isAbsolute(sshConfigPath)))
    throw new Error('SSHTK_MCP_SSH_CONFIG or sshConfigPath must be an absolute path');
  notesDirectory(config); // Validate before starting the MCP transport.
  return { ...limits(config), allowed: new Set(hosts), sshConfigPath,
    hostMemory: config.hostMemory, notesDir: config.notesDir };
}
