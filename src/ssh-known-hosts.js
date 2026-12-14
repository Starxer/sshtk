import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostMatches } from './ssh-config.js';

function hashedHost(pattern, host) {
  const [empty, version, salt, hash, ...rest] = pattern.split('|');
  if (empty !== '' || version !== '1' || !salt || !hash || rest.length) return false;
  const key = Buffer.from(salt, 'base64');
  const expected = Buffer.from(hash, 'base64');
  if (key.length !== 20 || expected.length !== 20) return false;
  return timingSafeEqual(createHmac('sha1', key).update(host).digest(), expected);
}

function matches(pattern, host) {
  return pattern.startsWith('|')
    ? hashedHost(pattern, host) || hashedHost(pattern, host.toLowerCase())
    : hostMatches(pattern.split(','), host);
}

const modernHostKeys = [
  'ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521',
  'rsa-sha2-512', 'rsa-sha2-256',
];
const supportedHostKeys = [...modernHostKeys, 'ssh-rsa', 'ssh-dss'];

function hostAlgorithms(config, preferred) {
  if (!config) return preferred.length ? { prepend: preferred } : undefined;
  const mode = config[0];
  const modified = ['+', '-', '^'].includes(mode);
  const patterns = (modified ? config.slice(1) : config).split(',');
  const expanded = [...new Set(patterns.flatMap((pattern) =>
    supportedHostKeys.filter((algorithm) => hostMatches([pattern], algorithm)),
  ))];
  if (mode === '-') {
    const remaining = [...new Set([...preferred, ...modernHostKeys])].filter((key) => !expanded.includes(key));
    if (!remaining.length) throw new Error('No supported SSH HostKeyAlgorithms configured');
    return remaining;
  }
  if (!expanded.length) throw new Error('No supported SSH HostKeyAlgorithms configured');
  if (mode === '+') return { prepend: preferred, append: expanded };
  if (mode === '^') return { prepend: [...new Set([...expanded, ...preferred])] };
  return expanded;
}

export function knownHostVerifier(target) {
  const allowed = [];
  const revoked = [];
  const algorithms = new Set();
  for (const file of target.knownHosts) {
    let contents;
    try {
      contents = readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    for (const line of contents.split(/\r?\n/)) {
      const fields = line.trim().split(/\s+/);
      if (!fields[0] || fields[0].startsWith('#')) continue;
      const marker = fields[0].startsWith('@') ? fields.shift() : undefined;
      const [pattern, type, base64] = fields;
      if (marker && marker !== '@revoked') continue;
      if (!type || !base64 || !matches(pattern, target.knownHost)) continue;
      const key = Buffer.from(base64, 'base64');
      if (key.length < 4 || key.readUInt32BE(0) !== Buffer.byteLength(type) ||
          !key.subarray(4, 4 + Buffer.byteLength(type)).equals(Buffer.from(type))) continue;
      if (marker === '@revoked') {
        revoked.push(key);
      } else {
        allowed.push(key);
        if (type === 'ssh-rsa') {
          algorithms.add('rsa-sha2-512');
          algorithms.add('rsa-sha2-256');
        } else if (modernHostKeys.includes(type)) {
          algorithms.add(type);
        }
      }
    }
  }
  return {
    algorithms: hostAlgorithms(target.hostKeyAlgorithms, [...algorithms]),
    verify: (key) => !revoked.some((candidate) => candidate.equals(key)) &&
      allowed.some((candidate) => candidate.equals(key)),
  };
}
