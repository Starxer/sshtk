# sshtk

A local **stdio MCP server** that reuses SSH connections through the Node.js `ssh2` library across tool calls. It runs as a child of your MCP client. No listening port, separate daemon, remote helper or agent-specific plugin is required.

## Install

Use Node.js 22+ on Windows, Linux or macOS. The MCP host needs no system SSH executable, control socket or WSL. Remote commands require a POSIX-compatible `sh` on the destination.

### From npm

For a published version, install the CLI once and verify it outside your MCP session:

```sh
npm install -g --ignore-scripts @starxer/sshtk@0.6.1
sshtk --version
sshtk --help
```

Alternatively, to run a pinned version without a global install, use `"command": "npx"` and `"args": ["--yes", "--ignore-scripts", "@starxer/sshtk@0.6.1"]` in the client example below. The first launch may need network access. In Windows PowerShell you can use `npm.cmd` and `npx.cmd`.

### From source

For an unpublished version or a local build, use a trusted checkout of [Starxer/sshtk](https://github.com/Starxer/sshtk):

```sh
npm ci --ignore-scripts
npm test
npm pack --ignore-scripts
npm install -g --ignore-scripts ./starxer-sshtk-0.6.1.tgz
```

To run directly after `npm ci`, use `"command": "node"` and `"args": ["D:/projects/sshtk/src/server.js"]`, substituting the absolute script path on your machine. Do not use `npm start` for MCP: stdout is reserved for protocol messages. See the [MIT License](https://github.com/Starxer/sshtk/blob/main/LICENSE).

## Connect a client

First configure a trusted, literal SSH alias such as `devbox` in your local OpenSSH config. Verify its host key through a trusted channel and set up non-interactive key authentication. For clients using `mcpServers`:

```json
{
  "mcpServers": {
    "sshtk": {
      "command": "sshtk",
      "env": { "SSHTK_MCP_HOSTS": "devbox" }
    }
  }
}
```

If the client does not inherit your shell's PATH, use the absolute executable path and ensure `node` is also on PATH, or invoke Node with the script as its first argument. For agent authentication, pass `SSH_AUTH_SOCK` or configure `IdentityAgent`. Windows defaults to the OpenSSH agent named pipe.

- `SSHTK_MCP_HOSTS` (required unless `hosts` is set in JSON): comma-separated, case-sensitive local alias names. Startup fails if any entry is missing. Addresses, usernames, ports and jump chains are not supplied by tools; configure them in OpenSSH. Only approved aliases may be selected as destinations. Their trusted OpenSSH configuration can use `ProxyJump` through other hosts.
- `SSHTK_MCP_SSH_CONFIG` (optional): absolute path to an alternative local config. Use a dedicated config when your regular SSH client relies on unsupported features.

### SSH configuration and migration

The client resolves common OpenSSH settings locally. A minimal configuration for an already verified host is

```sshconfig
Host devbox
    HostName dev.example.org
    Port 22
    User deploy
    IdentityFile ~/.ssh/id_ed25519
    UserKnownHostsFile ~/.ssh/known_hosts
```

Use forward slashes and quote paths containing spaces on Windows. The default user config is `~/.ssh/config`. Literal aliases, wildcard defaults, `Include`, common `Match` predicates, `ProxyJump`, `HostKeyAlias` and custom known-hosts files are supported. Only literal aliases may be approved as destinations. Jump hosts are selected by trusted configuration. Verify the key of each hop independently before adding it to known_hosts. For a nonstandard port, use `[hostname]:port` unless a host key alias is set.

This is a subset of OpenSSH configuration. Local command execution through `ProxyCommand` or `Match exec`, certificate authorities, GSSAPI and interactive password prompts are unsupported. Review any other custom client directives before migrating. Use an agent for encrypted keys. No agent forwarding is enabled.

**Trust boundary:** tools may execute arbitrary commands on approved hosts as your SSH account. Only enable this server for trusted clients. Keep config and key files private. Never put credentials in descriptions, command text or logs.

## Optional server settings (0.6.1)

Existing environment-only clients need no changes. To tune limits, set `SSHTK_MCP_CONFIG` to an absolute path to a local JSON file, or pass `--config /absolute/path/to/sshtk.json` (takes precedence). On Windows, use an absolute path such as `D:/settings/sshtk.json`. There is no automatic search in the current directory. The launcher reads the file once at startup. Keep your actual policy outside the repository. Restart the server to reload it.

```json
{
  "hosts": ["devbox"],
  "maxConnections": 16,
  "maxChannelsPerConnection": 4,
  "maxJobs": 128,
  "maxLogBytesPerStream": 16777216,
  "maxTotalLogBytes": 1073741824,
  "maxCommandBytes": 524288,
  "connectTimeoutSeconds": 30
}
```

The example shows default numeric limits. `hosts` is a non-empty array of literal aliases. `sshConfigPath` optionally specifies an absolute OpenSSH config path. `SSHTK_MCP_HOSTS` and non-empty `SSHTK_MCP_SSH_CONFIG` replace their corresponding file settings, not merge with them. An empty host override fails closed. Unknown keys, invalid values and files larger than 64 KiB are rejected. `ssh_connections` with `action: "list"` reports the effective numeric `limits`.

| Integer setting | Inclusive range |
| --- | --- |
| `maxConnections` | 1–128 |
| `maxChannelsPerConnection` | 1–64 |
| `maxJobs` | 1–4096 |
| `maxLogBytesPerStream` | 1024–1073741824 bytes |
| `maxTotalLogBytes` | 1024–1099511627776 bytes |
| `maxCommandBytes` | 1–1048576 bytes |
| `connectTimeoutSeconds` | 1–300 seconds |

Higher limits need sufficient file descriptors, storage and server-side channel capacity. They do not override OpenSSH server limits.

## Tools

Every call requires a short, non-blank `description` in the language of the agent's reply. This label is not sent to the remote shell.

| Tool | Purpose |
| --- | --- |
| `ssh_connections` | `list` approved aliases, jobs and quota; `connect` with a host alias or connection ID; `reconnect` and `disconnect` with an ID only. `force` is only valid for disconnect. |
| `ssh_exec` | Execute in a new remote `sh` with either `host` or `connectionId`. Optional `cwd` and `env` apply to this command only. No implicit `set -e`. |
| `ssh_job_output` | Read status, stdout and stderr. Pass the previous `nextCursor` as `cursor` for incremental output, or use `outputMode: "file"` for local snapshots. |
| `ssh_job_cancel` | Request local channel cancellation by `jobId`. Does not verify remote termination or cancel scheduler jobs. |
| `ssh_job_release` | Delete selected ended records, logs and snapshots with `jobIds` and `confirmDiscard: true`. Does not close connections. |

Example `ssh_exec` arguments:

```json
{
  "description": "Check the remote system name",
  "host": "devbox",
  "command": "uname -s",
  "queueTimeoutMs": 2000,
  "waitMs": 1000
}
```

Check the returned `status` and `exitCode`. If still running, collect the `jobId` with `ssh_job_output`. Reusing the same SSH connection reports `connectionReused: true` and the same `connectionId` and `generation`. A reconnect increments the generation; explicit disconnect invalidates the ID but retains old job records.

### Multiline commands and scripts

Keep using `ssh_exec.command`. The default maximum is **512 KiB of UTF-8**, not a character count. `SSH_COMMAND_TOO_LARGE` includes `commandBytes` and `maxCommandBytes` before connection setup. NUL and malformed Unicode are rejected. The server accepts MCP messages up to 8 MiB; clients may enforce smaller limits.

Short commands use `exec` if the fully quoted SSH command fits 32 KiB. Larger scripts use the same SSH channel's stdin, without putting the script in an OS argument or writing a remote script file. The remote POSIX `sh` buffers the whole script using `cat`, checks the received byte count before evaluation, and preserves trailing newlines. Truncated input fails before any script prefix runs. A successful send is not a remote completion acknowledgement. The script gets EOF on stdin; here-documents work, but interactive input is not supported. Normal OS limits still apply to individual programs and their arguments. The quoted wrapper including `cwd` and `env` must fit 32 KiB (`SSH_WRAPPER_TOO_LARGE`). Results include `commandTransport` (`exec` or `stdin`) and `commandBytes`.

### Log storage

The process-wide `maxTotalLogBytes` counts logical bytes in retained stdout, stderr **and** exported snapshots across jobs, not filesystem overhead, external copies or other processes. `quota` reports `usedLogBytes`, `remainingLogBytes`, `retainedLogBytes` and `exportedLogBytes`. Once storage is exhausted, channels keep draining. The affected stream keeps only its contiguous prefix even if space is freed later. Check `droppedBytes` and `lossReason` (`stream-limit`, `total-limit` or a write error). Save needed bytes and release finished jobs to reclaim space; lost bytes cannot be recovered.

Snapshot replacement credits both previous slots before checking the new size. An `SSH_LOG_QUOTA` refusal leaves the previous snapshots untouched. Use inline pagination, export only a suffix or release other jobs. Underlying filesystem failures during replacement may leave partial snapshots.

### Timing, limits and failures (defaults)

- Up to 16 connections per process, 4 channels per connection. `ssh_connections` reports `activeJobs`, `channelLimit`, `availableChannels` and `queuedJobs`. Connection setup happens before queueing (connection timeout: 30 seconds).
- `queueTimeoutMs`: 0–30000 ms, default 0. A full connection immediately returns `SSH_CHANNEL_BUSY` unless a positive FIFO wait is requested. `SSH_QUEUE_TIMEOUT` means the slot wait expired. Both return `executionMayHaveStarted: false` and `retrySafe: true`; no job is created. Cancelled waiters release their reservations.
- `waitMs`: 0–30000 ms after dispatch; default 10000 for execution, 0 for output reads. Set to 0 for a background job. `timeoutMs` separately limits the local channel after dispatch (0 = unlimited, maximum 24 hours). Set the MCP client's own deadline to account for setup, queueing and foreground wait.
- A process retains up to 128 jobs including pending reservations. Job results include `quota`; below 20% remaining, `quota.low` and `quota.warning` prompt cleanup. No automatic history deletion. Save needed output before release. `SSH_JOB_HISTORY_LIMIT` means nothing was dispatched.
- Inline output defaults to 32 KiB combined, adjustable with `outputLimitBytes` (256–262144 bytes). Each stream retains up to its first 16 MiB, counting excess as `droppedBytes`. Follow `hasMoreOutput` and `outputMayGrow`; `outputComplete` is false for known loss or uncertain termination. Cursors are byte offsets; use returned cursors to preserve UTF-8 boundaries.
- File export copies retained bytes from the cursor into private local files (0600 under a 0700 directory on Unix, inherited temporary-directory permissions on Windows). Repeated exports overwrite the snapshots. Release or normal server shutdown removes them. File paths are on the MCP host.
- `completed` can include nonzero remote exit codes. An explicit remote exit status of 255 is now distinguishable from local SSH errors and counts as a completed command. Transport loss without a confirmed exit status and cancellation are reported conservatively as `unknown`. Never blindly replay a possibly dispatched command. The server does not automatically retry it. A local timeout or channel close is not proof a remote process stopped.

Each server process owns one pool. If a client shares that process across conversations, those conversations share jobs and connections. Use separate processes for isolation. Idle connections persist across turns, not across process restarts. EOF, SIGINT or SIGTERM initiates cleanup; forced process kills cannot guarantee cleanup.

## Tests

`npm test` starts a temporary loopback-only ssh2 server with disposable keys. Tests cover MCP stdio, configuration, host verification, jump connections, reconnects, cancellation, long script delivery, output, log and job quotas and process isolation. No external SSH account is needed. Set `SSHTK_TEST_PACKAGE_DIR` to an absolute installed package directory to exercise a packaged build.

CI runs the suite on Windows, Linux and macOS with Node.js 22 and 24. Linux also runs `node --test checks/openssh.js` for interoperability with a real loopback OpenSSH daemon. That additional check requires `ssh-keygen`, `/usr/sbin/sshd` and permission to start it.
