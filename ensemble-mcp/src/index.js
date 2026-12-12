#!/usr/bin/env node
// Ensemble MCP server (stdio). Nothing but protocol may be written to stdout.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { JobManager } from './jobs.js';
import { buildGuideInstructions, initCore, registerCoreTools } from './tools/core.js';
import { registerMultiTools } from './tools/multi.js';
import { registerRouteTool } from './tools/route.js';

const config = loadConfig();
const depth = Number.parseInt(process.env.ENSEMBLE_DEPTH ?? '0', 10) || 0;
const jobs = new JobManager({ config, parentJobId: process.env.ENSEMBLE_PARENT_JOB || undefined });

const server = new McpServer(
  { name: 'ensemble', version: '0.1.0' },
  { instructions: buildGuideInstructions(config).text },
);
initCore({ config, jobs, depth, getClientName: () => server.server.getClientVersion()?.name });
registerCoreTools(server);
registerMultiTools(server);
registerRouteTool(server);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  try {
    await jobs.shutdown();
  } finally {
    process.exit(0);
  }
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);

await server.connect(new StdioServerTransport());
