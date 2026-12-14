import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Store } from '@petrinet/store';
import { openTestStore } from '../../../test-support/test-store.js';
import { createServer } from '../src/server.js';
import { startHttpServer } from '../src/http.js';

let store: Store;
let client: Client;

beforeAll(async () => {
  store = await openTestStore();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(store).connect(a);
  client = new Client({ name: 'test', version: '1' });
  await client.connect(b);
});
afterAll(async () => {
  await client.close();
  await store.close();
});

async function call(name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
  const text = r.content[0]!.text;
  return { isError: !!r.isError, text, data: text.startsWith('<') ? text : JSON.parse(text) };
}

describe('MCP server', () => {
  it('exposes the tool set with annotations', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['create_net', 'apply_net_changes', 'list_nets', 'classify', 'import_pnml']));
    expect(tools.find((t) => t.name === 'delete_net')!.annotations?.destructiveHint).toBe(true);
  });

  it('runs a full modelling round trip', async () => {
    const meta = await call('describe_metamodel');
    expect(meta.data.netTypes.map((t: { key: string }) => t.key)).toContain('pt');

    const created = await call('create_net', {
      name: 'Ampel',
      labels: ['demo'],
      places: [{ id: 'rot', initialMarking: 1 }, { id: 'gruen' }],
      transitions: [{ id: 'umschalten_gruen' }, { id: 'umschalten_rot' }],
      arcs: [
        { source: 'rot', target: 'umschalten_gruen' },
        { source: 'umschalten_gruen', target: 'gruen' },
        { source: 'gruen', target: 'umschalten_rot' },
        { source: 'umschalten_rot', target: 'rot' },
      ],
    });
    expect(created.isError).toBe(false);
    const id = created.data.net.id as string;
    expect(created.data.net.structuralClasses).toEqual(expect.arrayContaining(['state_machine', 'marked_graph', 'strongly_connected']));

    const bad = await call('apply_net_changes', { netId: id, operations: [{ op: 'addArc', source: 'rot', target: 'gruen' }] });
    expect(bad.isError).toBe(true);
    expect(bad.data.error).toBe('VALIDATION');

    const changed = await call('apply_net_changes', {
      netId: id,
      expectedVersion: 1,
      operations: [{ op: 'addPlace', id: 'gelb' }, { op: 'updatePlace', id: 'rot', name: 'Rot' }],
    });
    expect(changed.data.net.version).toBe(2);

    await call('define_meta_class', {
      key: 'steuerung',
      name: 'Steuerungslogik',
      appliesTo: 'net',
      attributeSchema: { type: 'object', properties: { sil: { type: 'integer', minimum: 0, maximum: 4 } } },
    });
    expect((await call('classify', { netId: id, metaClass: 'steuerung', attributes: { sil: 9 } })).isError).toBe(true);
    expect((await call('classify', { netId: id, metaClass: 'steuerung', attributes: { sil: 2 } })).isError).toBe(false);

    const found = await call('list_nets', { metaClass: 'steuerung', metaClassAttributes: { sil: 2 } });
    expect(found.data.items.map((n: { id: string }) => n.id)).toEqual([id]);

    const net = await call('get_net', { netId: id, includeClassifications: true });
    expect(net.data.classifications).toHaveLength(1);

    const pnml = await call('export_pnml', { netId: id });
    expect(pnml.text).toContain('<place id="gelb">');
    const imported = await call('import_pnml', { pnml: pnml.text, labels: ['reimport'] });
    expect(imported.data.imported[0].statistics.places).toBe(3);

    const missing = await call('get_net', { netId: '00000000-0000-7000-8000-000000000000' });
    expect(missing.data.error).toBe('NOT_FOUND');
  });

  it('serves the same tools over stateless Streamable HTTP', async () => {
    const http = await startHttpServer(store, { port: 0, host: '127.0.0.1' });
    const { port } = http.address() as AddressInfo;
    const c = new Client({ name: 'http-test', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    const r = (await c.callTool({ name: 'list_nets', arguments: { labels: ['demo'] } })) as { content: Array<{ text: string }> };
    expect(JSON.parse(r.content[0]!.text).items.length).toBeGreaterThan(0);
    await c.close();
    await new Promise((res) => http.close(res));
  });
});
