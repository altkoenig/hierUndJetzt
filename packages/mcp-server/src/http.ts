import express from 'express';
import type { Server } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { hostHeaderValidation, localhostHostValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import type { Store } from '@petrinet/store';
import { createServer } from './server.js';

export interface HttpOptions {
  port: number;
  host: string;
  /** Erlaubte Host-Header (Schutz gegen DNS-Rebinding), nötig bei host 0.0.0.0. */
  allowedHosts?: string[];
  /** Max. Größe eines Requests (z. B. für PNML-Importe). */
  bodyLimit?: string;
}

/**
 * Zustandsloser Streamable-HTTP-Transport: pro Request ein eigener Server, gemeinsamer Store.
 * Dadurch lassen sich beliebig viele Instanzen hinter einem Load-Balancer betreiben.
 */
export function startHttpServer(store: Store, opts: HttpOptions): Promise<Server> {
  const app = express();
  if (opts.allowedHosts?.length) app.use(hostHeaderValidation(opts.allowedHosts));
  else if (['127.0.0.1', 'localhost', '::1'].includes(opts.host)) app.use(localhostHostValidation());
  else console.error(`[petrinet-mcp] warning: listening on ${opts.host} without host validation or authentication`);
  app.use(express.json({ limit: opts.bodyLimit ?? '50mb' }));

  app.get('/health', async (_req, res) => {
    try {
      await store.db.query('SELECT 1');
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  app.post('/mcp', async (req, res) => {
    const server = createServer(store);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error('[petrinet-mcp] request failed', e);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  });
  const notAllowed = (_req: express.Request, res: express.Response) =>
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server)' }, id: null });
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);

  return new Promise((resolve) => {
    const httpServer = app.listen(opts.port, opts.host, () => resolve(httpServer));
  });
}
