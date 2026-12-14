#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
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

function localConfig(env) {
  const hosts = (env.SSHTK_MCP_HOSTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!hosts.length || hosts.some((host) => !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(host))) {
    throw new Error('Set SSHTK_MCP_HOSTS to a comma-separated list of approved local SSH aliases');
  }
  const sshConfigPath = env.SSHTK_MCP_SSH_CONFIG || undefined;
  if (sshConfigPath && !isAbsolute(sshConfigPath))
    throw new Error('SSHTK_MCP_SSH_CONFIG must be an absolute path');
  const localAliases = new Set(discoverAliases(sshConfigPath));
  if (hosts.some((host) => !localAliases.has(host)))
    throw new Error('Every SSHTK_MCP_HOSTS entry must be a literal alias in the local SSH configuration');
  return { allowed: new Set(hosts), sshConfigPath };
}

async function main() {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--help', '-h', '--version', '-v'].includes(args[0])) {
    console.log(
      ['--version', '-v'].includes(args[0])
        ? version
        : 'sshtk — OpenSSH MCP server (stdio)\nUsage: sshtk [--help | --version]\nRequired: SSHTK_MCP_HOSTS=alias1,alias2\nOptional: SSHTK_MCP_SSH_CONFIG=/absolute/path/to/config',
    );
    return;
  }
  if (args.length) throw new Error('Unknown argument. Use sshtk --help');
  const config = localConfig(process.env);
  const server = new Server({ name: 'sshtk', version }, { capabilities: { tools: {} } });
  const transport = new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 1024 * 1024 });
  const manager = new SshManager(config);
  const owner = `mcp-${randomUUID()}`; // A private owner for this single-client process.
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
        const result = await tool.execute(owner, args, signal);
        return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        const result = { message: error.message };
        for (const key of [
          'code',
          'quota',
          'executionMayHaveStarted',
          'retrySafe',
          'queueTimeoutMs',
          'connectionId',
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
