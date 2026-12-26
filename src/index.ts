#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createSyncBusMcpServer } from './server.js';

const debug = process.env.SYNCBUS_DEBUG === '1' || process.env.SYNCBUS_DEBUG === 'true';

const { server, client } = createSyncBusMcpServer({
  log: debug ? (msg) => console.error(`[syncbus-mcp] ${msg}`) : undefined,
});

const transport = new StdioServerTransport();

// Connect signaling lazily in background so nearby peers & incoming offers are ready immediately
void client.ensureConnected().catch((err) => {
  if (debug) {
    console.error(`[syncbus-mcp] Initial signaling connect deferred: ${String(err)}`);
  }
});

await server.connect(transport);

const shutdown = async () => {
  try {
    await client.close();
  } catch {
    // ignore
  }
  try {
    await server.close();
  } catch {
    // ignore
  }
  process.exit(0);
};

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
