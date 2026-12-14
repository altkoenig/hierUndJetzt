import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  ArcInputSchema,
  ArcKindSchema,
  BUILTIN_NET_TYPES,
  OperationSchema,
  parsePnml,
  PetriNetError,
  PlaceSchema,
  PropertiesSchema,
  STRUCTURAL_CLASSES,
  toPnml,
  TransitionSchema,
} from '@petrinet/core';
import type { Store } from '@petrinet/store';

export const SERVER_NAME = 'petrinet-repository';
export const SERVER_VERSION = '0.1.0';

const INSTRUCTIONS = `Repository for Petri nets (places, transitions, arcs) with a metamodel for classification.
- Nets have a net type (pt, colored, timed, ...; see describe_metamodel), labels and free properties.
- Structural classes (state_machine, free_choice, workflow_net, ...) are derived automatically on every write.
- Domain metamodel: define meta classes (with inheritance and a JSON Schema for attributes) via define_meta_class,
  then attach nets or single elements with classify. Search with list_nets(metaClass=...) or find_classified.
- Content is changed only through apply_net_changes (atomic batch of operations). Pass expectedVersion to avoid
  overwriting concurrent edits. Large nets: get_net returns truncated=true, then page with list_net_elements.
- Element ids are local to a net (e.g. "p1", "t_send") and shared by places, transitions and arcs.`;

const netId = z.string().describe('Net id (UUID)');
const expectedVersion = z.number().int().min(1).optional().describe('Optimistic lock: fail with CONFLICT if the net is not at this version');
const metaTarget = z.enum(['net', 'place', 'transition', 'arc']);

function ok(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

function fail(e: unknown): CallToolResult {
  const body =
    e instanceof PetriNetError
      ? { error: e.code, message: e.message, details: e.details }
      : { error: 'INTERNAL', message: e instanceof Error ? e.message : String(e) };
  if (!(e instanceof PetriNetError)) console.error('[petrinet-mcp] internal error', e);
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(body) }] };
}

/** Kapselt Handler: Fachfehler werden als isError-Ergebnis an das Modell zurückgegeben. */
const run =
  <A>(fn: (args: A) => Promise<unknown>) =>
  async (args: A): Promise<CallToolResult> => {
    try {
      return ok(await fn(args));
    } catch (e) {
      return fail(e);
    }
  };

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const;

export function createServer(store: Store): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });
  const { nets, meta } = store;

  // ------------------------------------------------------------------ Metamodell (Überblick)

  server.registerTool(
    'describe_metamodel',
    {
      title: 'Describe metamodel',
      description: 'Lists net types, automatically derived structural classes, arc kinds and the root meta classes of the domain metamodel. Call this first to orient yourself.',
      inputSchema: {},
      annotations: READ,
    },
    run(async () => ({
      netTypes: await nets.listNetTypes(),
      structuralClasses: STRUCTURAL_CLASSES,
      arcKinds: ArcKindSchema.options,
      rootMetaClasses: (await meta.listMetaClasses({ rootsOnly: true })).map((m) => ({ key: m.key, name: m.name, appliesTo: m.appliesTo, abstract: m.abstract })),
    })),
  );

  server.registerTool(
    'define_net_type',
    {
      title: 'Define net type',
      description: `Adds or renames a custom net type (built-in: ${BUILTIN_NET_TYPES.map((t) => t.key).join(', ')}).`,
      inputSchema: {
        key: z.string().describe('Lowercase key, e.g. "workflow-yawl"'),
        name: z.string(),
        description: z.string().optional(),
      },
      annotations: WRITE,
    },
    run(async (a) => nets.defineNetType(a.key, a.name, a.description)),
  );

  // ------------------------------------------------------------------ Netze

  server.registerTool(
    'create_net',
    {
      title: 'Create Petri net',
      description: 'Creates a net, optionally with its full content. Arc ids are generated when omitted. Returns the net summary with derived structural classes.',
      inputSchema: {
        name: z.string().min(1),
        description: z.string().optional(),
        netType: z.string().optional().describe('Net type key, default "pt"'),
        labels: z.array(z.string()).optional(),
        properties: PropertiesSchema.optional().describe('Free key/value metadata (filterable via list_nets.properties)'),
        places: z.array(PlaceSchema).optional(),
        transitions: z.array(TransitionSchema).optional(),
        arcs: z.array(ArcInputSchema).optional(),
        comment: z.string().optional().describe('Change log comment'),
      },
      annotations: WRITE,
    },
    run(async (a) => nets.createNet(a)),
  );

  server.registerTool(
    'get_net',
    {
      title: 'Get Petri net',
      description: 'Returns a net with all places, transitions and arcs. If the net has more than maxElements elements, only the summary is returned (truncated=true); use list_net_elements then.',
      inputSchema: {
        netId,
        maxElements: z.number().int().min(0).max(20000).optional().describe('Default 2000'),
        includeClassifications: z.boolean().optional().describe('Also return meta class assignments of the net and its elements'),
      },
      annotations: READ,
    },
    run(async (a) => {
      const net = await nets.getNet(a.netId, { maxElements: a.maxElements });
      return a.includeClassifications ? { ...net, classifications: await meta.getClassifications(a.netId) } : net;
    }),
  );

  server.registerTool(
    'list_nets',
    {
      title: 'Search Petri nets',
      description: 'Lists net summaries (newest first) filtered by text, type, labels, structural classes, meta class (incl. subclasses and attribute values), properties and size. Paginate with nextCursor.',
      inputSchema: {
        text: z.string().optional().describe('Full-text search in name and description'),
        netType: z.string().optional(),
        labels: z.array(z.string()).optional().describe('Net must carry all labels'),
        structuralClasses: z.array(z.string()).optional().describe('Net must have all classes, e.g. ["workflow_net","free_choice"]'),
        metaClass: z.string().optional().describe('Meta class key; matches nets classified (net- or element-level) with it'),
        includeSubclasses: z.boolean().optional().describe('Default true'),
        metaClassAttributes: PropertiesSchema.optional().describe('Subset match on classification attributes'),
        properties: PropertiesSchema.optional().describe('Subset match on net properties'),
        minPlaces: z.number().int().min(0).optional(),
        maxPlaces: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(500).optional().describe('Default 50'),
        cursor: z.string().optional(),
      },
      annotations: READ,
    },
    run(async (a) => nets.listNets(a)),
  );

  server.registerTool(
    'update_net_metadata',
    {
      title: 'Update net metadata',
      description: 'Changes name, description, net type, labels or properties (properties and labels are replaced, not merged).',
      inputSchema: {
        netId,
        expectedVersion,
        name: z.string().optional(),
        description: z.string().optional(),
        netType: z.string().optional(),
        labels: z.array(z.string()).optional(),
        properties: PropertiesSchema.optional(),
        comment: z.string().optional(),
      },
      annotations: WRITE,
    },
    run(async ({ netId: id, expectedVersion: v, comment, ...patch }) => nets.updateMetadata(id, patch, { expectedVersion: v, comment })),
  );

  server.registerTool(
    'apply_net_changes',
    {
      title: 'Change net content',
      description: `Applies a batch of operations atomically (all or nothing) and re-derives structural classes.
Operations: addPlace, addTransition, addArc (id optional), updatePlace, updateTransition, updateArc (only given fields change; null clears optional fields), removeNode (also removes its arcs and classifications), removeArc.
Example: [{"op":"addPlace","id":"p3","initialMarking":1},{"op":"addArc","source":"p3","target":"t1","weight":2}]`,
      inputSchema: {
        netId,
        expectedVersion,
        operations: z.array(OperationSchema).min(1).max(50000),
        comment: z.string().optional(),
      },
      annotations: WRITE,
    },
    run(async (a) => nets.applyChanges(a.netId, a.operations, { expectedVersion: a.expectedVersion, comment: a.comment })),
  );

  server.registerTool(
    'delete_net',
    {
      title: 'Delete net',
      description: 'Permanently deletes a net with its elements, history and classifications.',
      inputSchema: { netId },
      annotations: DESTRUCTIVE,
    },
    run(async (a) => {
      await nets.deleteNet(a.netId);
      return { deleted: a.netId };
    }),
  );

  server.registerTool(
    'list_net_elements',
    {
      title: 'Page through net elements',
      description: 'Returns places, transitions or arcs of a net ordered by id, for nets too large for get_net.',
      inputSchema: {
        netId,
        kind: z.enum(['place', 'transition', 'arc']),
        limit: z.number().int().min(1).max(5000).optional().describe('Default 500'),
        cursor: z.string().optional(),
      },
      annotations: READ,
    },
    run(async (a) => nets.listElements(a.netId, a.kind, a)),
  );

  server.registerTool(
    'get_net_history',
    {
      title: 'Get change history',
      description: 'Returns the change log of a net (newest first): version, comment and the operations applied.',
      inputSchema: {
        netId,
        limit: z.number().int().min(1).max(200).optional(),
        beforeVersion: z.number().int().optional().describe('Pagination: only versions below this'),
      },
      annotations: READ,
    },
    run(async (a) => nets.history(a.netId, a)),
  );

  server.registerTool(
    'analyze_net',
    {
      title: 'Analyze net structure',
      description: 'Structural analysis: structural classes, statistics, source/sink places and transitions, isolated nodes.',
      inputSchema: { netId },
      annotations: READ,
    },
    run(async (a) => nets.analyze(a.netId)),
  );

  // ------------------------------------------------------------------ PNML

  server.registerTool(
    'import_pnml',
    {
      title: 'Import PNML',
      description: 'Imports all nets of a PNML document (ISO/IEC 15909-2). Pages are flattened, graphics positions kept.',
      inputSchema: {
        pnml: z.string().min(1).describe('PNML XML document'),
        labels: z.array(z.string()).optional(),
        netType: z.string().optional().describe('Override the net type derived from the PNML type URI'),
      },
      annotations: WRITE,
    },
    run(async (a) => {
      const imported = parsePnml(a.pnml);
      const results = [];
      for (const n of imported) {
        const { net } = await nets.createNet({
          name: n.name,
          netType: a.netType ?? n.netType,
          labels: a.labels,
          properties: { pnmlId: n.pnmlId },
          places: n.places,
          transitions: n.transitions,
          arcs: n.arcs,
          comment: 'imported from PNML',
        });
        results.push({ id: net.id, name: net.name, statistics: net.statistics, structuralClasses: net.structuralClasses, warnings: n.warnings });
      }
      return { imported: results };
    }),
  );

  server.registerTool(
    'export_pnml',
    {
      title: 'Export PNML',
      description: 'Exports a net as PNML XML.',
      inputSchema: { netId },
      annotations: READ,
    },
    async (a) => {
      try {
        return { content: [{ type: 'text', text: toPnml(await nets.loadNet(a.netId)) }] };
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ------------------------------------------------------------------ Domänen-Metamodell

  server.registerTool(
    'define_meta_class',
    {
      title: 'Define meta class',
      description: 'Creates a meta class of the domain metamodel. Subclasses inherit appliesTo and the attribute schema (combined via allOf). Abstract classes cannot be assigned directly.',
      inputSchema: {
        key: z.string().describe('Unique key, e.g. "process.sales" or "activity.manual"'),
        name: z.string(),
        description: z.string().optional(),
        parentKey: z.string().optional(),
        appliesTo: metaTarget.optional().describe('Required for root classes: what can be classified'),
        attributeSchema: PropertiesSchema.optional().describe('JSON Schema for the classification attributes'),
        abstract: z.boolean().optional(),
      },
      annotations: WRITE,
    },
    run(async (a) => meta.defineMetaClass(a)),
  );

  server.registerTool(
    'update_meta_class',
    {
      title: 'Update meta class',
      description: 'Changes name, description, attribute schema or abstract flag. A new schema is rejected if existing classifications would violate it.',
      inputSchema: {
        key: z.string(),
        name: z.string().optional(),
        description: z.string().optional(),
        attributeSchema: PropertiesSchema.optional(),
        abstract: z.boolean().optional(),
      },
      annotations: WRITE,
    },
    run(async ({ key, ...patch }) => meta.updateMetaClass(key, patch)),
  );

  server.registerTool(
    'get_meta_class',
    {
      title: 'Get meta class',
      description: 'Returns a meta class with its ancestors, subclasses, effective attribute schema and usage count.',
      inputSchema: { key: z.string() },
      annotations: READ,
    },
    run(async (a) => meta.getMetaClass(a.key)),
  );

  server.registerTool(
    'list_meta_classes',
    {
      title: 'List meta classes',
      description: 'Lists meta classes, optionally filtered by target kind, parent or roots only.',
      inputSchema: { appliesTo: metaTarget.optional(), parentKey: z.string().optional(), rootsOnly: z.boolean().optional() },
      annotations: READ,
    },
    run(async (a) => meta.listMetaClasses(a)),
  );

  server.registerTool(
    'delete_meta_class',
    {
      title: 'Delete meta class',
      description: 'Deletes a meta class that has no subclasses and no classifications.',
      inputSchema: { key: z.string() },
      annotations: DESTRUCTIVE,
    },
    run(async (a) => {
      await meta.deleteMetaClass(a.key);
      return { deleted: a.key };
    }),
  );

  server.registerTool(
    'classify',
    {
      title: 'Classify net or element',
      description: 'Assigns a net (omit elementId) or one of its elements to a meta class, with attributes validated against the class schema. Re-classifying replaces the attributes.',
      inputSchema: {
        netId,
        elementId: z.string().optional(),
        metaClass: z.string().describe('Meta class key'),
        attributes: PropertiesSchema.optional(),
      },
      annotations: WRITE,
    },
    run(async (a) => meta.classify(a.netId, a.elementId, a.metaClass, a.attributes)),
  );

  server.registerTool(
    'unclassify',
    {
      title: 'Remove classification',
      description: 'Removes the assignment of a net or element to a meta class.',
      inputSchema: { netId, elementId: z.string().optional(), metaClass: z.string() },
      annotations: DESTRUCTIVE,
    },
    run(async (a) => {
      await meta.unclassify(a.netId, a.elementId, a.metaClass);
      return { removed: true };
    }),
  );

  server.registerTool(
    'get_classifications',
    {
      title: 'Get classifications of a net',
      description: 'Returns meta class assignments of a net and its elements (elementId null = the net itself).',
      inputSchema: { netId, elementId: z.string().optional(), netOnly: z.boolean().optional() },
      annotations: READ,
    },
    run(async (a) => meta.getClassifications(a.netId, a)),
  );

  server.registerTool(
    'find_classified',
    {
      title: 'Find classified nets and elements',
      description: 'Finds all nets/elements across the repository assigned to a meta class (by default incl. subclasses), optionally matching attribute values.',
      inputSchema: {
        metaClass: z.string(),
        includeSubclasses: z.boolean().optional(),
        attributes: PropertiesSchema.optional().describe('Subset match on attributes'),
        limit: z.number().int().min(1).max(1000).optional(),
        cursor: z.string().optional(),
      },
      annotations: READ,
    },
    run(async (a) => meta.findClassified(a)),
  );

  return server;
}
