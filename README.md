# sshtk

SSH over stdio MCP for Windows, Linux and macOS. Requires Node.js 22+ locally and POSIX `sh` remotely. No local SSH binary, WSL or remote helper required.

- **Persistent connections, isolated commands.** Reuse one SSH connection across calls. Run 4 channels concurrently by default, with optional FIFO queueing. Each command gets a fresh shell.
- **Long scripts.** Pass up to 512 KiB of UTF-8 by default (configurable to 1 MiB). Large scripts stream over stdin and run only after a byte-count check.
- **Background jobs.** Return immediately, collect stdout and stderr by byte cursor, or export local snapshots. Logs are bounded; dropped bytes are reported.
- **SSH routing.** Use approved aliases, SSH agents and multi-hop `ProxyJump` with host-key verification at each hop.

## Connect

Replace `devbox` with a literal alias from `~/.ssh/config`. Pin host keys and configure non-interactive key authentication. Only allow trusted clients: they can run arbitrary commands as the SSH user.

```json
{
  "mcpServers": {
    "sshtk": {
      "command": "npx",
      "args": ["--yes", "--ignore-scripts", "@starxer/sshtk@0.6.1"],
      "env": { "SSHTK_MCP_HOSTS": "devbox" }
    }
  }
}
```

## Run and collect

Every call requires a short `description` in the user's language. Never include secrets.

| Tool | Usage |
| --- | --- |
| `ssh_connections` | `action: "list"` shows aliases, connections, jobs, `limits` and `quota`. IDs belong to one server process. |
| `ssh_exec` | Pass `command` and either `host` or `connectionId`. Auto-connects. Optional `cwd`, `env`, `queueTimeoutMs`. No interactive stdin. |
| `ssh_job_output` | Pass `jobId` and the previous `nextCursor` as `cursor`. Use `outputMode: "file"` for snapshots. |
| `ssh_job_cancel` | Close the channel by `jobId`. Remote processes and scheduler jobs may continue. |
| `ssh_job_release` | Save output first. `jobIds` plus `confirmDiscard: true` deletes ended jobs, logs and snapshots. |

Example `ssh_exec` (background):

```json
{"description":"Check the remote OS","host":"devbox","command":"uname -s","waitMs":0}
```

While `running`, call `ssh_job_output` with `waitMs: 10000` even if `hasMoreOutput` is false. Drain remaining pages, then check `exitCode`, `outputComplete` and `droppedBytes`. **Never retry an `unknown` outcome without checking remote state.**

[Configuration and limits](https://github.com/Starxer/sshtk/blob/main/docs/reference.md) · Set `SSHTK_MCP_CONFIG` to an absolute JSON path.
