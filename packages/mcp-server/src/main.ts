#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { openStore } from '@petrinet/store';
import { createServer } from './server.js';
import { startHttpServer } from './http.js';

const { values } = parseArgs({
  options: {
    transport: { type: 'string', default: 'stdio' },
    port: { type: 'string', default: process.env.MCP_HTTP_PORT ?? '3333' },
    host: { type: 'string', default: process.env.MCP_HTTP_HOST ?? '127.0.0.1' },
    'allowed-hosts': { type: 'string', default: process.env.MCP_ALLOWED_HOSTS },
    'database-url': { type: 'string' },
    'pglite-dir': { type: 'string' },
  },
});

// Wichtig bei stdio: stdout gehört dem Protokoll, Logs nur nach stderr.
const store = await openStore({ databaseUrl: values['database-url'], pgliteDir: values['pglite-dir'] });
console.error(`[petrinet-mcp] storage: ${store.db.dialect}`);

const shutdown = async () => {
  await store.close().catch(() => undefined);
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

if (values.transport === 'http') {
  const port = Number(values.port);
  await startHttpServer(store, {
    port,
    host: values.host!,
    allowedHosts: values['allowed-hosts']?.split(',').map((h) => h.trim()).filter(Boolean),
  });
  console.error(`[petrinet-mcp] listening on http://${values.host}:${port}/mcp`);
} else if (values.transport === 'stdio') {
  await createServer(store).connect(new StdioServerTransport());
  process.stdin.on('end', shutdown);
} else {
  console.error(`unknown transport "${values.transport}" (stdio | http)`);
  process.exit(2);
}
