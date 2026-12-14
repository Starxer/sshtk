#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { localConfig, notesDirectory } from './config.js';
import { compactResult } from './compact.js';
import Ajv from 'ajv';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { createSshTools } from './tools.js';
import { discoverAliases, SshManager } from './manager.js';

async function main() {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--help', '-h', '--version', '-v'].includes(args[0])) {
    console.log(
      ['--version', '-v'].includes(args[0])
        ? version
        : 'sshtk — SSH2 MCP server (stdio)\nUsage: sshtk [--config /absolute/path.json | --help | --version]\nSet SSHTK_MCP_CONFIG or --config for JSON settings.\nApproved aliases: SSHTK_MCP_HOSTS=alias1,alias2 or config.hosts\nOptional: SSHTK_MCP_SSH_CONFIG=/absolute/path/to/config\nOffline recovery (stop all clients first): sshtk notes restore SNAPSHOT.db --confirm [--config /absolute/path.json]',
    );
    return;
  }
  if (args[0] === 'notes') {
    if (args[1] !== 'restore' || !args[2] || args[3] !== '--confirm' ||
        !(args.length === 4 || (args.length === 6 && args[4] === '--config')))
      throw new Error('Stop all clients first. Expected notes restore SNAPSHOT.db --confirm [--config /absolute/path.json]');
    const file = args[5] ?? process.env.SSHTK_MCP_CONFIG;
    const dir = notesDirectory(file !== undefined ? localConfig(process.env, file) : {});
    if (!dir) throw new Error('Host memory disabled');
    const { restoreNotes } = await import('./notes-store.js');
    console.log(JSON.stringify(restoreNotes(dir, args[2])));
    return;
  }
  if (args.length && (args.length !== 2 || args[0] !== '--config'))
    throw new Error('Expected --config /absolute/path.json. Use sshtk --help');
  const config = localConfig(process.env, args[1]);
  const localAliases = new Set(discoverAliases(config.sshConfigPath));
  if ([...config.allowed].some((host) => !localAliases.has(host)))
    throw new Error('Every approved host must be a literal alias in the local SSH configuration');
  const server = new Server({ name: 'sshtk', version }, { capabilities: { tools: {} } });
  const transport = new StdioServerTransport(process.stdin, process.stdout, {
    maxBufferSize: 8 * 1024 * 1024,
  });
  const manager = new SshManager(config);
  const ajv = new Ajv({ ownProperties: true });
  let closing = false;

  function shutdown(error) {
    if (closing) return;
    closing = true;
    if (error) console.error(`sshtk MCP: ${error.message}`);
    const cleanup = async () => {
      // Closing the protocol aborts its in-flight request signals before SSH cleanup.
      try {
        await server.close();
      } finally {
        await manager.dispose();
      }
    };
    void cleanup().then(
      () => process.exit(error ? 1 : 0),
      (failure) => {
        console.error(`sshtk MCP cleanup: ${failure.message}`);
        process.exit(1);
      },
    );
  }

  try {
    const definitions = createSshTools(manager).map((tool) => ({
      ...tool,
      validate: ajv.compile(tool.parameters),
      schema: { name: tool.name, description: tool.description, inputSchema: tool.parameters },
    }));
    const tools = new Map(definitions.map((tool) => [tool.name, tool]));
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: definitions.map((tool) => tool.schema),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
      const tool = tools.get(params.name);
      if (!tool) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${params.name}`);
      const args = params.arguments ?? {};
      if (!tool.validate(args))
        throw new McpError(ErrorCode.InvalidParams, ajv.errorsText(tool.validate.errors));
      try {
        if (closing) throw new Error('MCP server is closing');
        const result = await tool.execute(args, signal);
        const compact = compactResult(tool.name, result);
        // A successful read or cancellation can describe a failed or uncertain job.
        const isError = tool.name === 'ssh_exec' && ['failed', 'unknown'].includes(compact.status);
        return { isError, structuredContent: compact, content: [{ type: 'text', text: JSON.stringify(compact) }] };
      } catch (error) {
        const result = { code: error.code ?? 'SSH_TOOL_ERROR', message: error.message };
        for (const key of [
          'quota',
          'executionMayHaveStarted',
          'retrySafe',
          'queueTimeoutMs',
          'commandBytes',
          'maxCommandBytes',
          'requiredBytes',
          'connectionId',
          'current',
        ]) {
          if (error[key] !== undefined) result[key] = error[key];
        }
        return {
          isError: true,
          structuredContent: result,
          content: [{ type: 'text', text: JSON.stringify(result) }],
        };
      }
    });

    server.onclose = () => shutdown();
    server.onerror = (error) => console.error(`sshtk MCP protocol: ${error.message}`);
    process.stdin.once('end', () => shutdown());
    process.stdin.once('close', () => shutdown());
    process.stdin.once('error', shutdown);
    process.stdout.once('error', shutdown);
    process.once('SIGINT', () => shutdown());
    process.once('SIGTERM', () => shutdown());
    await server.connect(transport);
  } catch (error) {
    shutdown(error);
  }
}

main().catch((error) => {
  console.error(`sshtk MCP: ${error.message}`);
  process.exitCode = 1;
});
