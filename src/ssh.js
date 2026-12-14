import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import ssh2 from 'ssh2';
import { resolveHost } from './ssh-config.js';
import { knownHostVerifier } from './ssh-known-hosts.js';

const { Client, OpenSSHAgent, utils } = ssh2;

function jumpHost(spec) {
  const value = spec.replace(/^ssh:\/\//i, '');
  const match = /^(?:([^@]+)@)?(?:\[([^\]]+)\]|([^:[\]]+))(?::(\d+))?$/.exec(value);
  if (!match || /[\s\0/]/.test(value)) throw new Error(`Invalid SSH ProxyJump entry ${spec}`);
  const [, user, ipv6, host, port] = match;
  return {
    alias: ipv6 ?? host,
    overrides: { ...(user === undefined ? {} : { user }), ...(port === undefined ? {} : { port }) },
  };
}

function connectionRoute(host, path) {
  function resolveRoute({ alias, overrides }, previous = []) {
    const normalized = alias.toLowerCase();
    if (previous.includes(normalized) || previous.length >= 15) {
      throw new Error(`Recursive or excessive SSH ProxyJump chain at ${alias}`);
    }
    const target = resolveHost(alias, path, overrides);
    if (!target.jump) return [{ alias, ...target }];
    const hops = target.jump.split(',').map(jumpHost);
    const next = [...previous, normalized];
    const route = resolveRoute(hops[0], next);
    const seen = new Set([...next, ...route.map((hop) => hop.alias.toLowerCase())]);
    for (const hop of hops.slice(1)) {
      const name = hop.alias.toLowerCase();
      if (seen.has(name)) throw new Error(`Recursive SSH ProxyJump chain at ${hop.alias}`);
      seen.add(name);
      route.push({ alias: hop.alias, ...resolveHost(hop.alias, path, { ...hop.overrides, proxyjump: 'none' }) });
    }
    route.push({ alias, ...target });
    if (route.length > 16) throw new Error('Excessive SSH ProxyJump chain');
    return route;
  }
  return resolveRoute({ alias: host });
}

function keyFile(path) {
  try {
    const key = utils.parseKey(readFileSync(path));
    if (key instanceof Error) return [];
    return Array.isArray(key) ? key : [key];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

class FilteredAgent extends OpenSSHAgent {
  constructor(path, permitted, activeSockets, signal) {
    super(path);
    this.permitted = permitted;
    this.activeSockets = activeSockets;
    this.signal = signal;
  }

  getStream(callback) {
    if (this.signal.aborted) return callback(this.signal.reason);
    const socket = createConnection(this.socketPath);
    this.activeSockets.add(socket);
    let connected = false;
    socket.once('connect', () => {
      connected = true;
      callback(null, socket);
    });
    socket.on('error', () => {});
    socket.once('close', () => {
      this.activeSockets.delete(socket);
      if (!connected) callback(new Error('Failed to connect to SSH agent'));
    });
  }

  getIdentities(callback) {
    super.getIdentities((error, keys) => {
      if (error) return callback(error);
      callback(null, keys.filter((key) => this.permitted(key)));
    });
  }
}

function authentication(target, sockets, signal) {
  const { username } = target;
  const methods = ['none'];
  if (!target.publicKey) return methods;
  const agentKeys = new Set();
  const privateKeys = new Set();
  for (const path of target.identityFiles) {
    const keys = keyFile(path);
    if (target.agent && target.identitiesOnly) keys.push(...keyFile(`${path}.pub`));
    for (const key of keys) {
      const fingerprint = key.getPublicSSH().toString('base64');
      agentKeys.add(fingerprint);
      if (!key.isPrivateKey() || privateKeys.has(fingerprint)) continue;
      privateKeys.add(fingerprint);
      methods.push({ type: 'publickey', username, key });
    }
  }
  if (target.agent && (!target.identitiesOnly || agentKeys.size)) {
    const allowed = (key) => {
      const fingerprint = key.getPublicSSH().toString('base64');
      return !privateKeys.has(fingerprint) && (!target.identitiesOnly || agentKeys.has(fingerprint));
    };
    methods.push({ type: 'agent', username, agent: new FilteredAgent(target.agent, allowed, sockets, signal) });
  }
  return methods;
}

export async function connectSSH({ host, configPath, signal, timeoutMs = 30_000 }) {
  signal?.throwIfAborted();
  const route = connectionRoute(host, configPath);
  const clients = [];
  const sockets = new Set();
  const stop = new AbortController();
  const abort = () => stop.abort(signal.reason);
  const timer = setTimeout(() => stop.abort(new Error('SSH connection timed out')), timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  let disposing = false;
  function cleanup() {
    if (disposing) return;
    disposing = true;
    stop.abort();
    for (const socket of [...sockets].reverse()) socket.destroy();
  }
  function lost(target) {
    if (!disposing) stop.abort(new Error(`SSH connection closed by ${target.alias}`));
    cleanup();
  }
  function awaitStage(start) {
    return new Promise((resolve, reject) => {
      const aborted = () => finish(stop.signal.reason);
      let settled = false;
      function finish(error, result) {
        if (settled) return;
        settled = true;
        stop.signal.removeEventListener('abort', aborted);
        if (error) reject(error);
        else resolve(result);
      }
      if (stop.signal.aborted) return aborted();
      stop.signal.addEventListener('abort', aborted, { once: true });
      try {
        start(finish);
      } catch (error) {
        finish(error);
      }
    });
  }

  try {
    for (const target of route) {
      const verifier = knownHostVerifier(target);
      const authHandler = authentication(target, sockets, stop.signal);
      const parent = clients.at(-1);
      const socket = parent
        ? await awaitStage((done) => parent.forwardOut('127.0.0.1', 0, target.host, target.port, (error, channel) => {
          if (stop.signal.aborted) channel?.destroy();
          done(error, channel);
        }))
        : createConnection({ host: target.host, port: target.port });
      sockets.add(socket);
      const client = new Client();
      clients.push(client);
      let rejectedKey = false;
      let ready = false;
      await awaitStage((done) => {
        client.once('end', () => lost(target));
        client.once('close', () => lost(target));
        client.on('error', (error) => {
          if (ready) {
            cleanup();
          } else {
            const message = rejectedKey ? `Host key verification failed for ${target.alias} (${target.knownHost})` :
              `${target.alias}: ${error.message}`;
            done(new Error(message, { cause: error }));
          }
        });
        client.once('ready', () => {
          ready = true;
          done(null);
        });
        client.connect({
          host: target.host,
          port: target.port,
          username: target.username,
          sock: socket,
          readyTimeout: 0,
          keepaliveInterval: 20_000,
          keepaliveCountMax: 3,
          authHandler,
          hostVerifier: (key) => {
            rejectedKey = !verifier.verify(key);
            return !rejectedKey;
          },
          ...(verifier.algorithms ? { algorithms: { serverHostKey: verifier.algorithms } } : {}),
          agentForward: false,
        });
      });
    }
    stop.signal.throwIfAborted();
    const client = clients.at(-1);
    const end = client.end.bind(client);
    client.end = () => {
      end();
      cleanup();
      return client;
    };
    client.destroy = () => {
      cleanup();
      return client;
    };
    return client;
  } catch (error) {
    cleanup();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
