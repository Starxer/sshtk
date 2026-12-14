# sshtk

A local **stdio MCP server** that reuses native OpenSSH connections across tool calls. It runs as a child of your MCP client. No listening port, separate daemon, remote helper or agent-specific plugin is required.

## Install

Use Node.js 22+ on a Unix host with `/usr/bin/ssh` and OpenSSH control socket support. The integration tests run on Linux. From a trusted checkout:

```sh
npm ci --ignore-scripts
npm test                   # optional; see test requirements below
npm pack --ignore-scripts
npm install -g --ignore-scripts ./sshtk-0.5.0.tgz
sshtk --version
command -v sshtk
```

For a source checkout without a global install, use the absolute path to `src/server.js` as the executable after `npm ci`. The source is available under the [MIT License](LICENSE). The npm package is marked `private` to prevent accidental registry publication; install it from this repository. Run `sshtk` directly, not via `npm start`: stdout is reserved for MCP messages. Use `sshtk --help` outside the MCP session.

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

If the client does not inherit your shell's PATH, use the absolute executable path and ensure `node` is also on PATH, or invoke Node with the script as its first argument. If authentication uses `ssh-agent`, the client must pass the appropriate `SSH_AUTH_SOCK`.

- `SSHTK_MCP_HOSTS` (required): comma-separated, case-sensitive local alias names. Startup fails if any entry is missing. Addresses, usernames, ports and jump chains are not supplied by tools; configure them in OpenSSH. Only approved aliases may be selected as destinations. Their trusted OpenSSH configuration can use `ProxyJump` through other hosts.
- `SSHTK_MCP_SSH_CONFIG` (optional): absolute path to an alternative local config. Discovery supports simple `Host` lines and common `Include` patterns on a best-effort basis, not wildcard-only hosts, quoted names or a full OpenSSH parser. OpenSSH evaluates the actual routes and authentication options.

**Trust boundary:** tools may execute arbitrary commands on approved hosts as your SSH account. The alias list is not a remote shell sandbox. Local OpenSSH configuration is trusted code (`ProxyCommand`, `Match exec`). Only enable this server for trusted clients. It uses batch authentication and strict host-key checking, disables agent forwarding, additional forwarding and local commands on managed connections. Never put credentials in descriptions, command text or logs.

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

Check the returned `status` and `exitCode`. If still running, collect the `jobId` with `ssh_job_output`. Reusing the same master reports `connectionReused: true` and the same `connectionId` and `generation`. A reconnect increments the generation; explicit disconnect invalidates the ID but retains old job records.

### Timing, limits and failures

- Up to 16 connections per process, 4 channels per connection. `ssh_connections` reports `activeJobs`, `channelLimit`, `availableChannels` and `queuedJobs`. SSH setup or master validation happens before queueing (connection timeout: 30 seconds).
- `queueTimeoutMs`: 0–30000 ms, default 0. A full connection immediately returns `SSH_CHANNEL_BUSY` unless a positive FIFO wait is requested. `SSH_QUEUE_TIMEOUT` means the slot wait expired. Both return `executionMayHaveStarted: false` and `retrySafe: true`; no job is created. Cancelled waiters release their reservations.
- `waitMs`: 0–30000 ms after dispatch; default 10000 for execution, 0 for output reads. Set to 0 for a background job. `timeoutMs` separately limits the local channel after dispatch (0 = unlimited, maximum 24 hours). Set the MCP client's own deadline to account for setup, queueing and foreground wait.
- A process retains up to 128 jobs including pending reservations. Job results include `quota`; below 20% remaining, `quota.low` and `quota.warning` prompt cleanup. No automatic history deletion. Save needed output before release. `SSH_JOB_HISTORY_LIMIT` means nothing was dispatched.
- Inline output defaults to 32 KiB combined, adjustable with `outputLimitBytes` (256–262144 bytes). Each stream retains its first 16 MiB, counting excess as `droppedBytes`. Follow `hasMoreOutput` and `outputMayGrow`; `outputComplete` is false for known loss or uncertain termination. Cursors are byte offsets; use returned cursors to preserve UTF-8 boundaries.
- File export copies retained bytes from the cursor into private local files (0600 under a 0700 directory). Repeated exports overwrite the snapshots. Release or normal server shutdown removes them. File paths are on the MCP host.
- `completed` can include nonzero remote exit codes. Transport loss, exit 255 and cancellation are reported conservatively as `unknown`. Never blindly replay a possibly dispatched command. The server does not automatically retry it. A local timeout or channel close is not proof a remote process stopped.

Each server process owns one pool. If a client shares that process across conversations, those conversations share jobs and connections. Use separate processes for isolation. Idle masters persist across turns, not across process restarts. EOF, SIGINT or SIGTERM initiates cleanup; forced process kills cannot guarantee cleanup.

## Tests

`npm test` starts a temporary loopback-only OpenSSH server with disposable keys and config. It requires `ssh-keygen`, `/usr/sbin/sshd` and permission to launch it. Tests exercise the manager and real MCP stdio protocol, including alias policy, jump connections, reconnect validation, channel pressure, cancellation, output, quotas and process isolation. Set `SSHTK_TEST_PACKAGE_DIR` to an absolute installed package directory to verify a packaged build.
