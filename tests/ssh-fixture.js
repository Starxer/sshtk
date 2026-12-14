import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { once } from 'node:events';
import ssh2 from 'ssh2';

export const fixtureShell = process.env.SSHTK_TEST_SHELL ?? (process.platform === 'win32' ? null : 'sh');

function key() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  }).privateKey;
}

function runFixtureCommand(channel, command, quote) {
  if (command === 'exec sh -c ' + quote('fixture-close-without-exit')) {
    channel.end();
    return;
  }
  if (fixtureShell) {
    // Keep the SSH exec request separate from the channel's stdin. The
    // short receiver fits the Windows process command line, unlike its input.
    const child = spawn(fixtureShell, ['-c', command]);
    child.stdin.on('error', () => {});
    channel.pipe(child.stdin);
    child.stdout.pipe(channel, { end: false });
    child.stderr.pipe(channel.stderr, { end: false });
    child.once('close', (code) => {
      if (channel.destroyed) return;
      if (code !== null) channel.exit(code);
      channel.end();
    });
    channel.once('close', () => child.kill());
    return;
  }

  // Windows can run the transport tests without installing a POSIX shell.
  const wrapper = 'exec sh -c ';
  if (!command.startsWith(wrapper)) throw new Error(`Unexpected command wrapper ${command}`);
  const script = command.slice(wrapper.length + 1, -1).replaceAll("'\\''", "'");
  if (wrapper + quote(script) !== command) throw new Error(`Invalid command quoting ${command}`);
  if (script.startsWith('unset __sshtk_script\n')) {
    // No local shell: exercise real channel framing and the byte count.
    const chunks = [];
    channel.on('data', chunk => chunks.push(chunk));
    channel.once('end', () => {
      const input = Buffer.concat(chunks);
      if (!script.includes(`-eq ${input.length} ]`)) {
        channel.exit(125);
        channel.end();
        return;
      }
      runFixtureCommand(channel, wrapper + quote(input.toString('utf8').trimStart()), quote);
    });
    return;
  }
  const steps = script.split('; ');
  let timer;
  let exitCode = 0;
  channel.once('close', () => clearTimeout(timer));
  function next() {
    const step = steps.shift();
    if (step === undefined) {
      channel.exit(exitCode);
      channel.end();
      return;
    }
    if (step.startsWith('sleep ')) {
      timer = setTimeout(next, Number(step.slice(6)) * 1000);
      return;
    }
    if (step.startsWith('exit ')) {
      channel.exit(Number(step.slice(5)));
      channel.end();
      return;
    }
    exitCode = step === 'false' ? 1 : 0;
    if (step.startsWith('printf ')) {
      const stderr = step.endsWith(' >&2');
      const argument = step.slice(7, stderr ? -4 : undefined);
      const number = /^%0(\d+)d (\d+)$/.exec(argument);
      let output = argument;
      if (number) output = number[2].padStart(Number(number[1]), '0');
      else if (argument.startsWith("'%s' '")) output = argument.slice(6, -1);
      else if (argument.startsWith("'\\")) {
        output = Buffer.from(argument.slice(1, -1).split('\\').slice(1).map((part) => parseInt(part, 8)));
      }
      (stderr ? channel.stderr : channel).write(output);
    } else if (step !== 'true' && step !== 'false') {
      throw new Error(`Unknown fixture command ${step}`);
    }
    next();
  }
  next();
}

export async function startSshFixture(root, quote) {
  const hostKey = key();
  const clientKey = key();
  const hostPublicKey = ssh2.utils.parseKey(hostKey);
  const allowedKey = ssh2.utils.parseKey(clientKey);
  const clients = new Set();
  const commands = new Map();
  const server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
    clients.add(client);
    client.setNoDelay(true);
    client.on('error', () => {});
    client.once('close', () => clients.delete(client));
    client.on('authentication', (ctx) => {
      if (ctx.username !== 'fixture-user' || ctx.method !== 'publickey' ||
        ctx.key.algo !== allowedKey.type || !ctx.key.data.equals(allowedKey.getPublicSSH()) ||
        (ctx.signature && !allowedKey.verify(ctx.blob, ctx.signature, ctx.hashAlgo))) {
        ctx.reject(['publickey']);
      } else ctx.accept();
    });
    client.on('session', (accept) => {
      accept().on('exec', (acceptExec, _reject, info) => {
        commands.set(info.command, client);
        runFixtureCommand(acceptExec(), info.command, quote);
      });
    });
    client.on('tcpip', (accept, reject, { destIP, destPort }) => {
      if (destIP !== '127.0.0.1' || destPort !== server.address().port) return reject();
      const socket = createConnection({ host: destIP, port: destPort });
      socket.setNoDelay(true);
      socket.once('error', reject);
      socket.once('connect', () => {
        socket.removeListener('error', reject);
        const channel = accept();
        socket.on('error', () => channel.destroy());
        channel.on('error', () => socket.destroy());
        channel.once('close', () => socket.destroy());
        socket.once('close', () => channel.destroy());
        socket.pipe(channel).pipe(socket);
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const configPath = (name) => join(root, name).replaceAll('\\', '/');
  writeFileSync(join(root, 'client'), clientKey, { mode: 0o600 });
  writeFileSync(join(root, 'known_hosts'),
    `[127.0.0.1]:${port} ${hostPublicKey.type} ${hostPublicKey.getPublicSSH().toString('base64')}\n`);
  writeFileSync(join(root, 'ssh_config'), `Host fixture hop viajump
  HostName 127.0.0.1
  Port ${port}
  User fixture-user
  IdentityFile "${configPath('client')}"
  IdentitiesOnly yes
  UserKnownHostsFile "${configPath('known_hosts')}"
Host viajump
  ProxyJump hop
`);
  const clientFor = (script) => commands.get('exec sh -c ' + quote(script));
  return {
    clientFor,
    drop: (script) => clientFor(script)._sock.destroy(),
    async close() {
      for (const client of clients) client._sock.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
