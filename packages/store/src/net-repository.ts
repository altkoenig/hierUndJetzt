import {
  analyzeNet,
  applyOperations,
  conflict,
  contentToOperations,
  invalid,
  isUuid,
  notFound,
  uuidv7,
  type AnalysisResult,
  type ApplyResult,
  type ArcInput,
  type NetContent,
  type OperationInput,
  type PetriNet,
  type PlaceInput,
  type TransitionInput,
} from '@petrinet/core';
import type { Database, Queryable } from './db.js';
import {
  arcToRow,
  iso,
  nodeToRow,
  rowsToContent,
  toNetSummary,
  type ArcRow,
  type NetRow,
  type NetSummary,
  type NodeRow,
} from './rows.js';

/** Zeilen pro Bulk-Statement; begrenzt die Parametergröße bei sehr großen Netzen. */
const CHUNK = 5000;

export interface CreateNetInput {
  name: string;
  description?: string;
  netType?: string;
  labels?: string[];
  properties?: Record<string, unknown>;
  places?: PlaceInput[];
  transitions?: TransitionInput[];
  arcs?: ArcInput[];
  comment?: string;
}

export interface MetadataPatch {
  name?: string;
  description?: string;
  netType?: string;
  labels?: string[];
  properties?: Record<string, unknown>;
}

export interface NetFilter {
  /** Volltextsuche über Name und Beschreibung. */
  text?: string;
  netType?: string;
  /** Netz muss alle Labels tragen. */
  labels?: string[];
  /** Netz muss alle Strukturklassen besitzen. */
  structuralClasses?: string[];
  /** Netz (oder eines seiner Elemente) ist dieser Metaklasse zugeordnet. */
  metaClass?: string;
  /** Unterklassen der Metaklasse einbeziehen (Standard: true). */
  includeSubclasses?: boolean;
  /** Teilmenge der Klassifikationsattribute (JSON-Containment). */
  metaClassAttributes?: Record<string, unknown>;
  /** Teilmenge der Netz-Properties (JSON-Containment). */
  properties?: Record<string, unknown>;
  minPlaces?: number;
  maxPlaces?: number;
  limit?: number;
  cursor?: string;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface NetDetail extends NetSummary {
  /** true, wenn die Elemente wegen maxElements weggelassen wurden. */
  truncated: boolean;
  places?: PetriNet['places'];
  transitions?: PetriNet['transitions'];
  arcs?: PetriNet['arcs'];
}

export interface ChangeEntry {
  version: number;
  comment: string | null;
  operations: unknown[];
  createdAt: string;
}

export interface ChangeResult {
  net: NetSummary;
  appliedOperations: number;
  /** IDs der Kanten, die ohne explizite ID angelegt wurden, in Reihenfolge. */
  generatedArcIds: string[];
}

const NET_COLUMNS = `id, name, description, net_type, labels, properties, structural_classes,
  place_count, transition_count, arc_count, token_count, version, created_at, updated_at`;

const clampLimit = (limit: number | undefined, def: number, max: number) =>
  Math.min(Math.max(Math.trunc(limit ?? def), 1), max);

export class NetRepository {
  constructor(private readonly db: Database) {}

  // ---------------------------------------------------------------- Netztypen

  async listNetTypes() {
    const { rows } = await this.db.query<{ key: string; name: string; description: string; builtin: boolean }>(
      'SELECT key, name, description, builtin FROM net_types ORDER BY builtin DESC, key',
    );
    return rows;
  }

  async defineNetType(key: string, name: string, description = '') {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(key)) throw invalid('net type key must match ^[a-z][a-z0-9_-]{0,63}$');
    const { rows } = await this.db.query<{ builtin: boolean }>('SELECT builtin FROM net_types WHERE key = $1', [key]);
    if (rows[0]?.builtin) throw conflict(`net type "${key}" is built in and cannot be changed`);
    await this.db.query(
      `INSERT INTO net_types (key, name, description) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description`,
      [key, name, description],
    );
    return { key, name, description, builtin: false };
  }

  // ---------------------------------------------------------------- Schreiben

  async createNet(input: CreateNetInput): Promise<ChangeResult> {
    if (!input.name?.trim()) throw invalid('name is required');
    const netType = input.netType ?? 'pt';
    const ops = contentToOperations(input);
    const result = applyOperations({ places: [], transitions: [], arcs: [] }, ops);
    const analysis = analyzeNet(result.content);
    const id = uuidv7();

    return this.db.transaction(async (tx) => {
      await this.assertNetType(tx, netType);
      await tx.query(
        `INSERT INTO nets (id, name, description, net_type, labels, properties, structural_classes,
           place_count, transition_count, arc_count, token_count, version)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, 1)`,
        [
          id,
          input.name.trim(),
          input.description ?? '',
          netType,
          normalizeLabels(input.labels),
          JSON.stringify(input.properties ?? {}),
          analysis.classes,
          analysis.statistics.places,
          analysis.statistics.transitions,
          analysis.statistics.arcs,
          analysis.statistics.tokens,
        ],
      );
      await this.persistDelta(tx, id, result, new Map());
      await this.logChange(tx, id, 1, input.comment ?? 'created', [
        { op: 'createNet', name: input.name.trim(), netType },
        ...result.operations,
      ]);
      return {
        net: await this.summaryOrThrow(tx, id),
        appliedOperations: result.operations.length,
        generatedArcIds: generatedArcIds(ops, result),
      };
    });
  }

  /**
   * Wendet Änderungsoperationen atomar an. Mit expectedVersion wird optimistisch gesperrt:
   * weicht die Version ab, schlägt der Aufruf mit CONFLICT fehl.
   */
  async applyChanges(
    netId: string,
    ops: OperationInput[],
    opts: { expectedVersion?: number; comment?: string } = {},
  ): Promise<ChangeResult> {
    if (ops.length === 0) throw invalid('no operations given');
    return this.db.transaction(async (tx) => {
      const version = await this.lockNet(tx, netId, opts.expectedVersion);
      const current = await this.loadContent(tx, netId);
      const result = applyOperations(current, ops);
      const analysis = analyzeNet(result.content);
      const previousKinds = new Map<string, string>([
        ...current.places.map((p) => [p.id, 'place'] as [string, string]),
        ...current.transitions.map((t) => [t.id, 'transition'] as [string, string]),
      ]);
      await this.persistDelta(tx, netId, result, previousKinds);
      await this.updateDerived(tx, netId, version + 1, analysis);
      await this.logChange(tx, netId, version + 1, opts.comment ?? null, result.operations);
      return {
        net: await this.summaryOrThrow(tx, netId),
        appliedOperations: result.operations.length,
        generatedArcIds: generatedArcIds(ops, result),
      };
    });
  }

  async updateMetadata(netId: string, patch: MetadataPatch, opts: { expectedVersion?: number; comment?: string } = {}) {
    const sets: string[] = [];
    const params: unknown[] = [netId];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      sets.push(`${sql} = $${params.length}`);
    };
    if (patch.name !== undefined) {
      if (!patch.name.trim()) throw invalid('name must not be empty');
      add('name', patch.name.trim());
    }
    if (patch.description !== undefined) add('description', patch.description);
    if (patch.labels !== undefined) add('labels', normalizeLabels(patch.labels));
    if (patch.netType !== undefined) add('net_type', patch.netType);
    if (patch.properties !== undefined) {
      params.push(JSON.stringify(patch.properties));
      sets.push(`properties = $${params.length}::jsonb`);
    }
    if (sets.length === 0) throw invalid('nothing to update');
    return this.db.transaction(async (tx) => {
      const version = await this.lockNet(tx, netId, opts.expectedVersion);
      if (patch.netType !== undefined) await this.assertNetType(tx, patch.netType);
      await tx.query(`UPDATE nets SET ${sets.join(', ')}, version = version + 1, updated_at = now() WHERE id = $1`, params);
      await this.logChange(tx, netId, version + 1, opts.comment ?? null, [{ op: 'updateMetadata', ...patch }]);
      return this.summaryOrThrow(tx, netId);
    });
  }

  async deleteNet(netId: string): Promise<void> {
    if (!isUuid(netId)) throw notFound(`net ${netId}`);
    const { rows } = await this.db.query('DELETE FROM nets WHERE id = $1 RETURNING id', [netId]);
    if (rows.length === 0) throw notFound(`net ${netId}`);
  }

  // ---------------------------------------------------------------- Lesen

  async getSummary(netId: string): Promise<NetSummary> {
    return this.summaryOrThrow(this.db, netId);
  }

  async getNet(netId: string, opts: { maxElements?: number } = {}): Promise<NetDetail> {
    const summary = await this.summaryOrThrow(this.db, netId);
    const total = summary.statistics.places + summary.statistics.transitions + summary.statistics.arcs;
    if (total > (opts.maxElements ?? 2000)) return { ...summary, truncated: true };
    const content = await this.loadContent(this.db, netId);
    return { ...summary, truncated: false, ...content };
  }

  /** Lädt das vollständige Netz (für Export/Analyse). */
  async loadNet(netId: string): Promise<PetriNet> {
    const s = await this.summaryOrThrow(this.db, netId);
    const content = await this.loadContent(this.db, netId);
    return { id: s.id, name: s.name, description: s.description, netType: s.netType, labels: s.labels, properties: s.properties, ...content };
  }

  async analyze(netId: string): Promise<AnalysisResult> {
    await this.summaryOrThrow(this.db, netId);
    return analyzeNet(await this.loadContent(this.db, netId));
  }

  async listNets(filter: NetFilter = {}): Promise<Page<NetSummary>> {
    const where: string[] = [];
    const params: unknown[] = [];
    const p = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };
    if (filter.text?.trim()) where.push(`n.search @@ plainto_tsquery('simple', ${p(filter.text.trim())})`);
    if (filter.netType) where.push(`n.net_type = ${p(filter.netType)}`);
    if (filter.labels?.length) where.push(`n.labels @> ${p(normalizeLabels(filter.labels))}::text[]`);
    if (filter.structuralClasses?.length) where.push(`n.structural_classes @> ${p(filter.structuralClasses)}::text[]`);
    if (filter.properties && Object.keys(filter.properties).length)
      where.push(`n.properties @> ${p(JSON.stringify(filter.properties))}::jsonb`);
    if (filter.minPlaces !== undefined) where.push(`n.place_count >= ${p(filter.minPlaces)}`);
    if (filter.maxPlaces !== undefined) where.push(`n.place_count <= ${p(filter.maxPlaces)}`);
    if (filter.metaClass) {
      const key = p(filter.metaClass);
      const classIds =
        filter.includeSubclasses === false
          ? `SELECT id FROM meta_classes WHERE key = ${key}`
          : `WITH RECURSIVE mc AS (SELECT id FROM meta_classes WHERE key = ${key}
               UNION ALL SELECT m.id FROM meta_classes m JOIN mc ON m.parent_id = mc.id) SELECT id FROM mc`;
      const attrs = filter.metaClassAttributes && Object.keys(filter.metaClassAttributes).length
        ? ` AND c.attributes @> ${p(JSON.stringify(filter.metaClassAttributes))}::jsonb`
        : '';
      where.push(`EXISTS (SELECT 1 FROM classifications c WHERE c.net_id = n.id AND c.meta_class_id IN (${classIds})${attrs})`);
    }
    if (filter.cursor) {
      if (!isUuid(filter.cursor)) throw invalid('invalid cursor');
      where.push(`n.id < ${p(filter.cursor)}::uuid`);
    }
    const limit = clampLimit(filter.limit, 50, 500);
    const sql = `SELECT ${NET_COLUMNS} FROM nets n ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY n.id DESC LIMIT ${limit + 1}`;
    const { rows } = await this.db.query<NetRow>(sql, params);
    const items = rows.slice(0, limit).map(toNetSummary);
    return { items, nextCursor: rows.length > limit ? items[items.length - 1]!.id : null };
  }

  /** Blättert durch die Elemente eines (großen) Netzes, sortiert nach ID. */
  async listElements(netId: string, kind: 'place' | 'transition' | 'arc', opts: { cursor?: string; limit?: number } = {}) {
    await this.summaryOrThrow(this.db, netId);
    const limit = clampLimit(opts.limit, 500, 5000);
    const params: unknown[] = [netId, opts.cursor ?? ''];
    let items: unknown[];
    if (kind === 'arc') {
      const { rows } = await this.db.query<ArcRow>(
        `SELECT id, source, target, weight, kind, inscription, properties, graphics FROM arcs
         WHERE net_id = $1 AND id > $2 ORDER BY id LIMIT ${limit + 1}`,
        params,
      );
      items = rowsToContent([], rows).arcs;
    } else {
      const { rows } = await this.db.query<NodeRow>(
        `SELECT id, kind, name, initial_marking, capacity, guard, properties, graphics FROM nodes
         WHERE net_id = $1 AND kind = $3 AND id > $2 ORDER BY id LIMIT ${limit + 1}`,
        [...params, kind],
      );
      const c = rowsToContent(rows, []);
      items = kind === 'place' ? c.places : c.transitions;
    }
    const page = items.slice(0, limit) as Array<{ id: string }>;
    return { items: page, nextCursor: items.length > limit ? page[page.length - 1]!.id : null };
  }

  async history(netId: string, opts: { limit?: number; beforeVersion?: number } = {}): Promise<Page<ChangeEntry>> {
    await this.summaryOrThrow(this.db, netId);
    const limit = clampLimit(opts.limit, 20, 200);
    const { rows } = await this.db.query<{ version: number; comment: string | null; operations: unknown[]; created_at: Date }>(
      `SELECT version, comment, operations, created_at FROM net_changes
       WHERE net_id = $1 AND version < $2 ORDER BY version DESC LIMIT ${limit + 1}`,
      [netId, opts.beforeVersion ?? 2147483647],
    );
    const items = rows.slice(0, limit).map((r) => ({ version: r.version, comment: r.comment, operations: r.operations, createdAt: iso(r.created_at) }));
    return { items, nextCursor: rows.length > limit ? String(items[items.length - 1]!.version) : null };
  }

  // ---------------------------------------------------------------- intern

  private async summaryOrThrow(q: Queryable, netId: string): Promise<NetSummary> {
    if (!isUuid(netId)) throw notFound(`net ${netId}`);
    const { rows } = await q.query<NetRow>(`SELECT ${NET_COLUMNS} FROM nets WHERE id = $1`, [netId]);
    if (!rows[0]) throw notFound(`net ${netId}`);
    return toNetSummary(rows[0]);
  }

  private async lockNet(tx: Queryable, netId: string, expectedVersion?: number): Promise<number> {
    if (!isUuid(netId)) throw notFound(`net ${netId}`);
    const { rows } = await tx.query<{ version: number }>('SELECT version FROM nets WHERE id = $1 FOR UPDATE', [netId]);
    if (!rows[0]) throw notFound(`net ${netId}`);
    if (expectedVersion !== undefined && rows[0].version !== expectedVersion)
      throw conflict(`net ${netId} is at version ${rows[0].version}, expected ${expectedVersion}`, { currentVersion: rows[0].version });
    return rows[0].version;
  }

  private async assertNetType(q: Queryable, key: string) {
    const { rows } = await q.query('SELECT 1 FROM net_types WHERE key = $1', [key]);
    if (!rows[0]) throw invalid(`unknown net type "${key}" (see list_net_types)`);
  }

  private async loadContent(q: Queryable, netId: string): Promise<NetContent> {
    const [nodes, arcs] = [
      await q.query<NodeRow>(
        'SELECT id, kind, name, initial_marking, capacity, guard, properties, graphics FROM nodes WHERE net_id = $1 ORDER BY id',
        [netId],
      ),
      await q.query<ArcRow>(
        'SELECT id, source, target, weight, kind, inscription, properties, graphics FROM arcs WHERE net_id = $1 ORDER BY id',
        [netId],
      ),
    ];
    return rowsToContent(nodes.rows, arcs.rows);
  }

  /** Schreibt nur das Delta: Löschungen, dann Upserts von Knoten, dann Kanten (FK-Reihenfolge). */
  private async persistDelta(tx: Queryable, netId: string, r: ApplyResult, previousKinds: Map<string, string>) {
    const placeIds = new Set(r.content.places.map((p) => p.id));
    const nodeRows = r.upsertedNodes.map((n) => nodeToRow(n, placeIds.has(n.id) ? 'place' : 'transition'));
    // Klassifikationen hängen an Element-IDs: bei Entfernen oder Artwechsel (Stelle <-> Transition) verwerfen.
    const kindChanged = nodeRows.filter((n) => previousKinds.has(n.id) && previousKinds.get(n.id) !== n.kind).map((n) => n.id);
    const dropClassifications = [...r.removedNodeIds, ...r.removedArcIds, ...kindChanged];

    for (const ids of chunks(r.removedArcIds)) await tx.query('DELETE FROM arcs WHERE net_id = $1 AND id = ANY($2::text[])', [netId, ids]);
    for (const ids of chunks(r.removedNodeIds)) await tx.query('DELETE FROM nodes WHERE net_id = $1 AND id = ANY($2::text[])', [netId, ids]);
    for (const ids of chunks(dropClassifications))
      await tx.query('DELETE FROM classifications WHERE net_id = $1 AND element_id = ANY($2::text[])', [netId, ids]);

    for (const batch of chunks(nodeRows)) {
      await tx.query(
        `INSERT INTO nodes (net_id, id, kind, name, initial_marking, capacity, guard, properties, graphics)
         SELECT $1, x.id, x.kind, x.name, x.initial_marking, x.capacity, x.guard, x.properties, x.graphics
         FROM jsonb_to_recordset($2::jsonb) AS x(id text, kind text, name text, initial_marking integer,
              capacity integer, guard text, properties jsonb, graphics jsonb)
         ON CONFLICT (net_id, id) DO UPDATE SET kind = EXCLUDED.kind, name = EXCLUDED.name,
           initial_marking = EXCLUDED.initial_marking, capacity = EXCLUDED.capacity, guard = EXCLUDED.guard,
           properties = EXCLUDED.properties, graphics = EXCLUDED.graphics`,
        [netId, JSON.stringify(batch)],
      );
    }
    for (const batch of chunks(r.upsertedArcs.map(arcToRow))) {
      await tx.query(
        `INSERT INTO arcs (net_id, id, source, target, weight, kind, inscription, properties, graphics)
         SELECT $1, x.id, x.source, x.target, x.weight, x.kind, x.inscription, x.properties, x.graphics
         FROM jsonb_to_recordset($2::jsonb) AS x(id text, source text, target text, weight integer,
              kind text, inscription text, properties jsonb, graphics jsonb)
         ON CONFLICT (net_id, id) DO UPDATE SET source = EXCLUDED.source, target = EXCLUDED.target,
           weight = EXCLUDED.weight, kind = EXCLUDED.kind, inscription = EXCLUDED.inscription,
           properties = EXCLUDED.properties, graphics = EXCLUDED.graphics`,
        [netId, JSON.stringify(batch)],
      );
    }
  }

  private async updateDerived(tx: Queryable, netId: string, version: number, a: AnalysisResult) {
    await tx.query(
      `UPDATE nets SET structural_classes = $2, place_count = $3, transition_count = $4, arc_count = $5,
         token_count = $6, version = $7, updated_at = now() WHERE id = $1`,
      [netId, a.classes, a.statistics.places, a.statistics.transitions, a.statistics.arcs, a.statistics.tokens, version],
    );
  }

  private async logChange(tx: Queryable, netId: string, version: number, comment: string | null, operations: unknown[]) {
    await tx.query('INSERT INTO net_changes (net_id, version, comment, operations) VALUES ($1, $2, $3, $4::jsonb)', [
      netId,
      version,
      comment,
      JSON.stringify(operations),
    ]);
  }
}

function chunks<T>(items: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function normalizeLabels(labels: string[] | undefined): string[] {
  return [...new Set((labels ?? []).map((l) => l.trim()).filter(Boolean))].sort();
}

function generatedArcIds(input: OperationInput[], result: ApplyResult): string[] {
  return result.operations.filter((op, i) => op.op === 'addArc' && (input[i] as { id?: string }).id === undefined).map((op) => (op as { id: string }).id);
}
