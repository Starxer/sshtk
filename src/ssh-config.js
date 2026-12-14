import { globSync, readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

const home = homedir();
const sshHome = join(home, '.ssh');
const userConfig = join(sshHome, 'config');
const systemSsh = process.platform === 'win32'
  ? process.env.ProgramData && join(process.env.ProgramData, 'ssh')
  : '/etc/ssh';

export const defaultKnownHosts = [
  join(sshHome, 'known_hosts'),
  join(sshHome, 'known_hosts2'),
];
export const globalKnownHosts = systemSsh
  ? [join(systemSsh, 'ssh_known_hosts'), join(systemSsh, 'ssh_known_hosts2')]
  : [];

function words(line) {
  const values = [];
  let value = '';
  let quote = '';
  let started = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (!quote && /\s/.test(c)) {
      if (started) values.push(value);
      value = '';
      started = false;
    } else if (!quote && c === '#' && !started) {
      break;
    } else if (c === '\\' && /[\s"']/.test(line[i + 1] ?? '')) {
      value += line[++i];
      started = true;
    } else if (c === quote) {
      quote = '';
    } else if (!quote && (c === '"' || c === "'")) {
      quote = c;
      started = true;
    } else {
      value += c;
      started = true;
    }
  }
  if (quote) throw new Error('Unterminated quote');
  if (started) values.push(value);
  return values;
}

export function hostMatches(patterns, host) {
  let matched = false;
  for (const pattern of patterns) {
    const negative = pattern.startsWith('!');
    const body = negative ? pattern.slice(1) : pattern;
    const re = body.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    if (!new RegExp(`^${re}$`, 'i').test(host)) continue;
    if (negative) return false;
    matched = true;
  }
  return matched;
}

export function expandPath(value, tokens = {}) {
  const expanded = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => {
    if (!Object.hasOwn(process.env, name)) throw new Error(`SSH config references unset environment variable ${name}`);
    return process.env[name];
  }).replace(/%([%a-zA-Z])/g, (_, token) => {
    if (token === '%') return '%';
    if (!Object.hasOwn(tokens, token)) throw new Error(`Unsupported SSH config token %${token}`);
    return tokens[token];
  });
  return /^~(?:[\\/]|$)/.test(expanded) ? join(home, expanded.slice(2)) : expanded;
}

function configFiles(path) {
  return path
    ? [[path, sshHome, false]]
    : [[userConfig, sshHome, true], ...(systemSsh ? [[join(systemSsh, 'ssh_config'), systemSsh, true]] : [])];
}

function walk(file, base, optional, visit, stack = []) {
  file = resolve(file);
  if (stack.includes(file) || stack.length >= 16) throw new Error(`Recursive SSH Include in ${file}`);
  let contents;
  try {
    contents = readFileSync(file, 'utf8');
  } catch (error) {
    if (optional && error.code === 'ENOENT') return;
    throw error;
  }
  const ancestors = [...stack, file];
  for (const [index, line] of contents.split(/\r?\n/).entries()) {
    const match = line.trimStart().match(/^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+|$)(.*)$/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    let values;
    try {
      values = words(match[2]);
    } catch (error) {
      throw new Error(`${file}:${index + 1}: ${error.message}`, { cause: error });
    }
    if (key !== 'include') {
      visit(key, values);
      continue;
    }
    if (!visit(key, values)) continue;
    for (const value of values) {
      const pattern = expandPath(value);
      const absolute = isAbsolute(pattern) ? pattern : resolve(base, pattern);
      const paths = /[*?\[]/.test(pattern)
        ? globSync(absolute.replaceAll('\\', '/')).sort()
        : [absolute];
      for (const included of paths) walk(included, base, true, visit.scoped(), ancestors);
    }
  }
}

export function discoverAliases(path) {
  const aliases = new Set();
  const visit = (key, values) => {
    if (key === 'host') {
      for (const name of values) if (/^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(name)) aliases.add(name);
    }
    return true;
  };
  visit.scoped = () => visit;
  for (const args of configFiles(path)) walk(...args, visit);
  return [...aliases];
}

const scalar = new Set([
  'hostname', 'port', 'user', 'proxyjump', 'proxycommand', 'identityagent',
  'identitiesonly', 'hostkeyalias', 'pubkeyauthentication', 'hostkeyalgorithms',
  'preferredauthentications', 'certificatefile', 'knownhostscommand', 'revokedhostkeys',
  'canonicalizehostname', 'checkhostip', 'requiredrsasize', 'proxyusefdpass', 'pkcs11provider',
  'securitykeyprovider', 'bindaddress', 'bindinterface', 'pubkeyacceptedalgorithms', 'pubkeyacceptedkeytypes',
  'casignaturealgorithms', 'kexalgorithms', 'ciphers', 'macs',
]);
const lists = new Set(['userknownhostsfile', 'globalknownhostsfile']);
const defaultIdentities = ['id_rsa', 'id_ecdsa', 'id_ed25519', 'id_ecdsa_sk', 'id_ed25519_sk'];

export function resolveHost(alias, path, overrides = {}) {
  const options = { ...overrides };
  const identityFiles = [];
  const localUser = userInfo().username;
  function visitor(active = true) {
    const visit = (key, values) => {
      if (key === 'include') return active;
      if (key === 'host') {
        active = hostMatches(values, alias);
        return;
      }
      if (key === 'match') {
        active = matchConditions(values, alias, options, localUser);
        return;
      }
      if (!active) return;
      if (key === 'identityfile') {
        if (values[0] === undefined || values.length !== 1) throw new Error('Invalid SSH IdentityFile');
        if (!identityFiles.includes(values[0])) identityFiles.push(values[0]);
      } else if (lists.has(key) && options[key] === undefined) {
        if (!values.length) throw new Error(`Invalid SSH ${key}`);
        options[key] = values;
      } else if (scalar.has(key) && options[key] === undefined) {
        if (key === 'proxycommand' && options.proxyjump !== undefined) return;
        if (key === 'proxyjump' && options.proxycommand !== undefined) return;
        if (!values.length || (values.length !== 1 && key !== 'proxycommand' && key !== 'knownhostscommand')) {
          throw new Error(`Invalid SSH ${key}`);
        }
        options[key] = values.join(' ');
      }
    };
    visit.scoped = () => visitor(active);
    return visit;
  }
  for (const args of configFiles(path)) walk(...args, visitor());
  const host = (options.hostname ?? alias).replace(/%([%h])/g, (_, token) => token === '%' ? '%' : alias);
  const username = options.user ?? localUser;
  const portText = options.port ?? '22';
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || port < 1 || port > 65535) throw new Error(`Invalid SSH port for ${alias}`);
  if (options.proxycommand && options.proxycommand.toLowerCase() !== 'none') {
    throw new Error(`SSH ProxyCommand for ${alias} is unsupported. Use ProxyJump.`);
  }
  for (const [key, defaults] of Object.entries({
    CertificateFile: ['none'], KnownHostsCommand: ['none'], RevokedHostKeys: ['none'],
    CanonicalizeHostname: ['no'], CheckHostIP: ['no'], RequiredRSASize: ['1024'],
    ProxyUseFdpass: ['no'], PKCS11Provider: ['none'], SecurityKeyProvider: ['internal'],
    BindAddress: ['none'], BindInterface: ['none'],
    PubkeyAcceptedAlgorithms: [], PubkeyAcceptedKeyTypes: [], CASignatureAlgorithms: [],
    KexAlgorithms: [], Ciphers: [], MACs: [],
  })) {
    const value = options[key.toLowerCase()];
    if (value !== undefined && !defaults.includes(value.toLowerCase())) {
      throw new Error(`SSH ${key} for ${alias} is unsupported`);
    }
  }
  const tokens = { d: home, h: host, n: alias, p: String(port), r: username, u: localUser };
  const paths = (values) => values.filter((value) => value.toLowerCase() !== 'none').map((v) => expandPath(v, tokens));
  const agent = agentPath(options.identityagent, tokens);
  return {
    host,
    username,
    port,
    jump: options.proxyjump?.toLowerCase() === 'none' ? undefined : options.proxyjump,
    knownHost: options.hostkeyalias ?? (port === 22 ? host : `[${host}]:${port}`),
    knownHosts: [...paths(options.userknownhostsfile ?? defaultKnownHosts), ...paths(options.globalknownhostsfile ?? globalKnownHosts)],
    identityFiles: paths(identityFiles.length ? identityFiles : defaultIdentities.map((name) => join(sshHome, name))),
    identitiesOnly: options.identitiesonly?.toLowerCase() === 'yes',
    publicKey: options.pubkeyauthentication?.toLowerCase() !== 'no' &&
      (!options.preferredauthentications || options.preferredauthentications.toLowerCase().split(',').includes('publickey')),
    hostKeyAlgorithms: options.hostkeyalgorithms,
    agent,
  };
}

function agentPath(value, tokens) {
  if (value?.toLowerCase() === 'none') return undefined;
  if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(value ?? '')) return process.env[value.slice(1)];
  if (value && value !== 'SSH_AUTH_SOCK') return expandPath(value, tokens);
  return process.env.SSH_AUTH_SOCK || (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
}

function matchConditions(values, alias, options, localUser) {
  if (values.length === 1 && values[0].toLowerCase() === 'all') return true;
  const candidates = {
    host: options.hostname ?? alias,
    originalhost: alias,
    user: options.user ?? localUser,
    localuser: localUser,
  };
  let matches = true;
  for (let i = 0; i < values.length; i += 2) {
    const token = values[i].toLowerCase();
    const inverse = token.startsWith('!');
    const name = inverse ? token.slice(1) : token;
    if (!Object.hasOwn(candidates, name) || !values[i + 1]) throw new Error(`Unsupported SSH Match condition: ${name}`);
    if (hostMatches(values[i + 1].split(','), candidates[name]) === inverse) matches = false;
  }
  return matches;
}
