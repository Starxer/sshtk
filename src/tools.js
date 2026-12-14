const string = (description) => ({ type: 'string', description, minLength: 1 });
const number = (description, minimum, maximum) => ({ type: 'integer', minimum, maximum, description });
const label = string(
  'Briefly describe the intended action in the same language as your reply to the user. Use one line, active voice, no secrets.',
);
const host = string(
  'Approved literal SSH alias from ssh_connections list. User, port and jump hosts come from local OpenSSH config.',
);
const connectionId = string('Connection ID returned by this MCP process.');
const jobId = string('Job ID returned by this MCP process.');
const outputLimitBytes = number('Combined inline output budget, default 32768 bytes.', 256, 262144);
const cursor = {
  type: 'object',
  additionalProperties: false,
  properties: { stdout: { type: 'integer', minimum: 0 }, stderr: { type: 'integer', minimum: 0 } },
  description: 'Pass the previous nextCursor for bytewise incremental reads; omit to start at byte zero.',
};

export function createSshTools(manager) {
  const tools = [];
  function register(name, description, properties, required, execute) {
    tools.push({
      name,
      description,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: { description: label, ...properties },
        required: ['description', ...required],
      },
      async execute(owner, { description, ...args }, signal) {
        signal.throwIfAborted();
        if (!description.trim()) throw new Error('Invalid description: expected a non-blank action label');
        return execute(owner, args, signal);
      },
    });
  }

  register(
    'ssh_connections',
    'List approved SSH aliases, connections, channel availability, queued requests and retained jobs. Connect with host or connectionId. Reconnect or disconnect with connectionId only. Idle connections persist until disconnect or server exit.',
    {
      action: { type: 'string', enum: ['list', 'connect', 'disconnect', 'reconnect'] },
      host,
      connectionId,
      force: {
        type: 'boolean',
        description: 'Disconnect only: also close active channels. Remote processes may survive.',
      },
    },
    ['action'],
    (owner, args, signal) => {
      const { action, host, connectionId, force } = args;
      if (force !== undefined && action !== 'disconnect')
        throw new Error('force is only valid for disconnect');
      if (action === 'list') {
        if (host !== undefined || connectionId !== undefined) throw new Error('list takes no destination');
        return manager.list(owner);
      }
      if (action === 'connect')
        return manager.connect(owner, args, signal).then(({ c, reused }) => ({ ...manager.view(c), reused }));
      if (host !== undefined || !connectionId)
        throw new Error(`${action} requires connectionId only, not host`);
      if (action === 'disconnect') return manager.disconnect(owner, connectionId, force);
      if (action === 'reconnect') return manager.reconnect(owner, connectionId, signal);
      throw new Error('Invalid action');
    },
  );

  register(
    'ssh_exec',
    'Run a command in a fresh remote sh, reusing a persistent connection. Specify exactly one approved host alias or connectionId. Returns a jobId for output/cancel. Never replay an uncertain command automatically. Check quota and release saved jobs when low.',
    {
      host,
      connectionId,
      command: string(
        `Remote sh command or multiline script, up to ${manager.limits.maxCommandBytes} UTF-8 bytes. Long scripts use buffered SSH stdin. No interactive input or implicit set -e.`,
      ),
      cwd: string('Remote working directory for this command only.'),
      env: {
        type: 'object',
        additionalProperties: { type: 'string' },
        description: 'Environment for this command only.',
      },
      queueTimeoutMs: number(
        'Channel wait after SSH setup. Default 0: fail immediately when full, without dispatch.',
        0,
        30000,
      ),
      waitMs: number(
        'Foreground wait after dispatch. Default 10000; 0 returns a background job ID.',
        0,
        30000,
      ),
      timeoutMs: number(
        'Local SSH channel lifetime after dispatch. Default 0: unlimited. Remote descendants may survive.',
        0,
        86400000,
      ),
      outputLimitBytes,
    },
    ['command'],
    (owner, args, signal) => manager.exec(owner, args, signal),
  );

  register(
    'ssh_job_output',
    'Read job status and bounded stdout/stderr. Follow nextCursor while hasMoreOutput. Check outputComplete, droppedBytes and lossReason. Unknown status does not imply that it is safe to retry.',
    {
      jobId,
      cursor,
      outputLimitBytes,
      waitMs: number('Wait for completion, default 0.', 0, 30000),
      outputMode: {
        type: 'string',
        enum: ['inline', 'file'],
        description:
          'Default inline. File mode overwrites private local snapshots from cursor; they expire on job release or server exit.',
      },
    },
    ['jobId'],
    (owner, args, signal) => manager.jobOutput(owner, args, signal),
  );
  register(
    'ssh_job_cancel',
    'Request cancellation of a local SSH channel only. Remote processes may survive. Does not cancel scheduler jobs.',
    { jobId },
    ['jobId'],
    (owner, args) => manager.cancel(owner, args.jobId),
  );
  register(
    'ssh_job_release',
    'Discard local records, logs and snapshots for explicit ended jobs to recover quota. Save needed output first. Does not close the connection or signal remote processes.',
    {
      jobIds: { type: 'array', minItems: 1, maxItems: 128, items: jobId },
      confirmDiscard: {
        type: 'boolean',
        description: 'Must be true to permanently discard selected results, including unread output.',
      },
    },
    ['jobIds', 'confirmDiscard'],
    (owner, args) => manager.releaseJobs(owner, args),
  );
  return tools;
}
