import { Ajv, type ValidateFunction } from 'ajv';
import { conflict, invalid, isUuid, notFound, uuidv7 } from '@petrinet/core';
import type { Database, Queryable } from './db.js';
import { iso } from './rows.js';

export type MetaTarget = 'net' | 'place' | 'transition' | 'arc';

export interface MetaClass {
  id: string;
  key: string;
  name: string;
  description: string;
  parentKey: string | null;
  appliesTo: MetaTarget;
  attributeSchema: Record<string, unknown>;
  abstract: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface MetaClassDetail extends MetaClass {
  /** Vererbungskette von der Wurzel bis zur Klasse selbst (Keys). */
  ancestors: string[];
  /** Effektives Schema: allOf der Schemata entlang der Vererbungskette. */
  effectiveSchema: Record<string, unknown>;
  subclasses: string[];
  classificationCount: number;
}

export interface DefineMetaClassInput {
  key: string;
  name: string;
  description?: string;
  parentKey?: string;
  appliesTo?: MetaTarget;
  attributeSchema?: Record<string, unknown>;
  abstract?: boolean;
}

export interface Classification {
  netId: string;
  /** null = das Netz selbst */
  elementId: string | null;
  metaClass: string;
  attributes: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

interface MetaClassRow {
  id: string;
  key: string;
  name: string;
  description: string;
  parent_id: string | null;
  parent_key: string | null;
  applies_to: MetaTarget;
  attribute_schema: Record<string, unknown>;
  abstract: boolean;
  created_at: Date;
  updated_at: Date;
}

const META_COLUMNS = `m.id, m.key, m.name, m.description, m.parent_id, p.key AS parent_key, m.applies_to,
  m.attribute_schema, m.abstract, m.created_at, m.updated_at`;
const META_FROM = 'meta_classes m LEFT JOIN meta_classes p ON p.id = m.parent_id';
const KEY_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,199}$/;

const toMetaClass = (r: MetaClassRow): MetaClass => ({
  id: r.id,
  key: r.key,
  name: r.name,
  description: r.description,
  parentKey: r.parent_key,
  appliesTo: r.applies_to,
  attributeSchema: r.attribute_schema,
  abstract: r.abstract,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

export class MetaModelRepository {
  private readonly ajv = new Ajv({ allErrors: true, strict: false });
  private readonly validators = new Map<string, ValidateFunction>();

  constructor(private readonly db: Database) {}

  async defineMetaClass(input: DefineMetaClassInput): Promise<MetaClassDetail> {
    if (!KEY_RE.test(input.key)) throw invalid(`meta class key must match ${KEY_RE}`);
    if (!input.name?.trim()) throw invalid('name is required');
    const schema = input.attributeSchema ?? {};
    this.compileSchema(schema);
    await this.db.transaction(async (tx) => {
      const existing = await tx.query('SELECT 1 FROM meta_classes WHERE key = $1', [input.key]);
      if (existing.rows[0]) throw conflict(`meta class "${input.key}" already exists (use update_meta_class)`);
      let parentId: string | null = null;
      let appliesTo = input.appliesTo;
      if (input.parentKey) {
        const parent = await this.rowByKey(tx, input.parentKey);
        if (appliesTo && appliesTo !== parent.applies_to)
          throw invalid(`appliesTo "${appliesTo}" differs from parent "${parent.key}" (${parent.applies_to})`);
        parentId = parent.id;
        appliesTo = parent.applies_to;
      }
      if (!appliesTo) throw invalid('appliesTo is required for root meta classes');
      await tx.query(
        `INSERT INTO meta_classes (id, key, name, description, parent_id, applies_to, attribute_schema, abstract)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
        [uuidv7(), input.key, input.name.trim(), input.description ?? '', parentId, appliesTo, JSON.stringify(schema), input.abstract ?? false],
      );
    });
    return this.getMetaClass(input.key);
  }

  /**
   * Ändert eine Metaklasse. Bei neuem Attributschema werden alle bestehenden Klassifikationen
   * der Klasse und ihrer Unterklassen erneut validiert; bei Verstößen wird nichts geändert.
   */
  async updateMetaClass(
    key: string,
    patch: { name?: string; description?: string; attributeSchema?: Record<string, unknown>; abstract?: boolean },
  ): Promise<MetaClassDetail> {
    if (patch.attributeSchema) this.compileSchema(patch.attributeSchema);
    await this.db.transaction(async (tx) => {
      const row = await this.rowByKey(tx, key);
      await tx.query(
        `UPDATE meta_classes SET name = COALESCE($2, name), description = COALESCE($3, description),
           attribute_schema = COALESCE($4::jsonb, attribute_schema), abstract = COALESCE($5, abstract), updated_at = now()
         WHERE id = $1`,
        [row.id, patch.name?.trim() || null, patch.description ?? null, patch.attributeSchema ? JSON.stringify(patch.attributeSchema) : null, patch.abstract ?? null],
      );
      if (patch.attributeSchema) {
        const { rows: classes } = await tx.query<{ id: string }>(
          `WITH RECURSIVE mc AS (SELECT id FROM meta_classes WHERE id = $1
             UNION ALL SELECT m.id FROM meta_classes m JOIN mc ON m.parent_id = mc.id) SELECT id FROM mc`,
          [row.id],
        );
        const violations: unknown[] = [];
        for (const c of classes) {
          const validate = await this.validatorFor(tx, c.id, true);
          const { rows } = await tx.query<{ net_id: string; element_id: string; attributes: unknown }>(
            'SELECT net_id, element_id, attributes FROM classifications WHERE meta_class_id = $1',
            [c.id],
          );
          for (const r of rows) {
            if (!validate(r.attributes))
              violations.push({ netId: r.net_id, elementId: r.element_id || null, errors: this.ajv.errorsText(validate.errors) });
            if (violations.length >= 20) break;
          }
        }
        if (violations.length) throw conflict('new schema would invalidate existing classifications', violations);
      }
    });
    return this.getMetaClass(key);
  }

  async deleteMetaClass(key: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const row = await this.rowByKey(tx, key);
      const sub = await tx.query('SELECT 1 FROM meta_classes WHERE parent_id = $1 LIMIT 1', [row.id]);
      if (sub.rows[0]) throw conflict(`meta class "${key}" has subclasses`);
      const used = await tx.query('SELECT 1 FROM classifications WHERE meta_class_id = $1 LIMIT 1', [row.id]);
      if (used.rows[0]) throw conflict(`meta class "${key}" is still used by classifications`);
      await tx.query('DELETE FROM meta_classes WHERE id = $1', [row.id]);
    });
  }

  async getMetaClass(key: string): Promise<MetaClassDetail> {
    const row = await this.rowByKey(this.db, key);
    const chain = await this.chain(this.db, row.id);
    const { rows: subs } = await this.db.query<{ key: string }>('SELECT key FROM meta_classes WHERE parent_id = $1 ORDER BY key', [row.id]);
    const { rows: cnt } = await this.db.query<{ n: number | string }>('SELECT count(*) AS n FROM classifications WHERE meta_class_id = $1', [row.id]);
    return {
      ...toMetaClass(row),
      ancestors: chain.map((c) => c.key),
      effectiveSchema: effectiveSchema(chain),
      subclasses: subs.map((s) => s.key),
      classificationCount: Number(cnt[0]?.n ?? 0),
    };
  }

  async listMetaClasses(filter: { appliesTo?: MetaTarget; parentKey?: string; rootsOnly?: boolean } = {}): Promise<MetaClass[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.appliesTo) {
      params.push(filter.appliesTo);
      where.push(`m.applies_to = $${params.length}`);
    }
    if (filter.parentKey) {
      params.push(filter.parentKey);
      where.push(`p.key = $${params.length}`);
    } else if (filter.rootsOnly) where.push('m.parent_id IS NULL');
    const { rows } = await this.db.query<MetaClassRow>(
      `SELECT ${META_COLUMNS} FROM ${META_FROM} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY m.key LIMIT 1000`,
      params,
    );
    return rows.map(toMetaClass);
  }

  /** Ordnet ein Netz (elementId leer) oder ein Netzelement einer Metaklasse zu (Upsert). */
  async classify(netId: string, elementId: string | undefined, metaClassKey: string, attributes: Record<string, unknown> = {}): Promise<Classification> {
    return this.db.transaction(async (tx) => {
      const mc = await this.rowByKey(tx, metaClassKey);
      if (mc.abstract) throw invalid(`meta class "${metaClassKey}" is abstract; use a concrete subclass`);
      const target = await this.targetKind(tx, netId, elementId);
      if (target !== mc.applies_to)
        throw invalid(`meta class "${metaClassKey}" applies to ${mc.applies_to}, but ${elementId ? `element "${elementId}"` : 'the target'} is a ${target}`);
      const validate = await this.validatorFor(tx, mc.id);
      if (!validate(attributes)) throw invalid(`attributes do not match schema of "${metaClassKey}": ${this.ajv.errorsText(validate.errors)}`, validate.errors);
      const { rows } = await tx.query<{ created_at: Date; updated_at: Date }>(
        `INSERT INTO classifications (net_id, element_id, meta_class_id, attributes) VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (net_id, element_id, meta_class_id) DO UPDATE SET attributes = EXCLUDED.attributes, updated_at = now()
         RETURNING created_at, updated_at`,
        [netId, elementId ?? '', mc.id, JSON.stringify(attributes)],
      );
      return { netId, elementId: elementId ?? null, metaClass: metaClassKey, attributes, createdAt: iso(rows[0]!.created_at), updatedAt: iso(rows[0]!.updated_at) };
    });
  }

  async unclassify(netId: string, elementId: string | undefined, metaClassKey: string): Promise<void> {
    const mc = await this.rowByKey(this.db, metaClassKey);
    const { rows } = await this.db.query(
      'DELETE FROM classifications WHERE net_id = $1 AND element_id = $2 AND meta_class_id = $3 RETURNING 1',
      [isUuid(netId) ? netId : '00000000-0000-0000-0000-000000000000', elementId ?? '', mc.id],
    );
    if (!rows[0]) throw notFound('classification');
  }

  /** Klassifikationen eines Netzes; elementId '' bzw. undefined = alle, null-String nicht nötig. */
  async getClassifications(netId: string, opts: { elementId?: string; netOnly?: boolean } = {}): Promise<Classification[]> {
    if (!isUuid(netId)) throw notFound(`net ${netId}`);
    const params: unknown[] = [netId];
    let cond = '';
    if (opts.netOnly) cond = " AND c.element_id = ''";
    else if (opts.elementId !== undefined) {
      params.push(opts.elementId);
      cond = ' AND c.element_id = $2';
    }
    const { rows } = await this.db.query<ClassificationRow>(
      `SELECT c.net_id, c.element_id, m.key, c.attributes, c.created_at, c.updated_at
       FROM classifications c JOIN meta_classes m ON m.id = c.meta_class_id
       WHERE c.net_id = $1${cond} ORDER BY c.element_id, m.key LIMIT 10000`,
      params,
    );
    return rows.map(toClassification);
  }

  /** Netzübergreifende Suche: alle Zuordnungen zu einer Metaklasse (optional inkl. Unterklassen). */
  async findClassified(filter: {
    metaClass: string;
    includeSubclasses?: boolean;
    attributes?: Record<string, unknown>;
    limit?: number;
    cursor?: string;
  }) {
    const root = await this.rowByKey(this.db, filter.metaClass);
    const params: unknown[] = [root.id];
    const classIds =
      filter.includeSubclasses === false
        ? 'SELECT $1::uuid'
        : `WITH RECURSIVE mc AS (SELECT id FROM meta_classes WHERE id = $1
             UNION ALL SELECT m.id FROM meta_classes m JOIN mc ON m.parent_id = mc.id) SELECT id FROM mc`;
    let cond = '';
    if (filter.attributes && Object.keys(filter.attributes).length) {
      params.push(JSON.stringify(filter.attributes));
      cond += ` AND c.attributes @> $${params.length}::jsonb`;
    }
    if (filter.cursor) {
      const [net, element] = decodeCursor(filter.cursor);
      params.push(net, element);
      cond += ` AND (c.net_id, c.element_id) > ($${params.length - 1}::uuid, $${params.length})`;
    }
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 1000);
    const { rows } = await this.db.query<ClassificationRow>(
      `SELECT c.net_id, c.element_id, m.key, c.attributes, c.created_at, c.updated_at
       FROM classifications c JOIN meta_classes m ON m.id = c.meta_class_id
       WHERE c.meta_class_id IN (${classIds})${cond}
       ORDER BY c.net_id, c.element_id LIMIT ${limit + 1}`,
      params,
    );
    const items = rows.slice(0, limit).map(toClassification);
    const last = items[items.length - 1];
    return { items, nextCursor: rows.length > limit && last ? encodeCursor(last.netId, last.elementId ?? '') : null };
  }

  // ---------------------------------------------------------------- intern

  private compileSchema(schema: Record<string, unknown>) {
    if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) throw invalid('attributeSchema must be a JSON Schema object');
    try {
      this.ajv.compile(schema);
    } catch (e) {
      throw invalid(`attributeSchema is not a valid JSON Schema: ${(e as Error).message}`);
    }
  }

  private async validatorFor(q: Queryable, classId: string, fresh = false): Promise<ValidateFunction> {
    const chain = await this.chain(q, classId);
    const cacheKey = chain.map((c) => `${c.id}@${iso(c.updated_at)}`).join('/');
    let v = fresh ? undefined : this.validators.get(cacheKey);
    if (!v) {
      v = this.ajv.compile(effectiveSchema(chain));
      if (!fresh) this.validators.set(cacheKey, v);
    }
    return v;
  }

  /** Vererbungskette Wurzel -> Klasse. */
  private async chain(q: Queryable, classId: string): Promise<MetaClassRow[]> {
    const { rows } = await q.query<MetaClassRow & { depth: number }>(
      `WITH RECURSIVE chain AS (
         SELECT m.*, 0 AS depth FROM meta_classes m WHERE m.id = $1
         UNION ALL SELECT m.*, chain.depth + 1 FROM meta_classes m JOIN chain ON m.id = chain.parent_id WHERE chain.depth < 50)
       SELECT * FROM chain ORDER BY depth DESC`,
      [classId],
    );
    return rows;
  }

  private async rowByKey(q: Queryable, key: string): Promise<MetaClassRow> {
    const { rows } = await q.query<MetaClassRow>(`SELECT ${META_COLUMNS} FROM ${META_FROM} WHERE m.key = $1`, [key]);
    if (!rows[0]) throw notFound(`meta class "${key}"`);
    return rows[0];
  }

  private async targetKind(q: Queryable, netId: string, elementId: string | undefined): Promise<MetaTarget> {
    if (!isUuid(netId)) throw notFound(`net ${netId}`);
    const net = await q.query('SELECT 1 FROM nets WHERE id = $1', [netId]);
    if (!net.rows[0]) throw notFound(`net ${netId}`);
    if (!elementId) return 'net';
    const node = await q.query<{ kind: 'place' | 'transition' }>('SELECT kind FROM nodes WHERE net_id = $1 AND id = $2', [netId, elementId]);
    if (node.rows[0]) return node.rows[0].kind;
    const arc = await q.query('SELECT 1 FROM arcs WHERE net_id = $1 AND id = $2', [netId, elementId]);
    if (arc.rows[0]) return 'arc';
    throw notFound(`element "${elementId}" in net ${netId}`);
  }
}

interface ClassificationRow {
  net_id: string;
  element_id: string;
  key: string;
  attributes: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

const toClassification = (r: ClassificationRow): Classification => ({
  netId: r.net_id,
  elementId: r.element_id || null,
  metaClass: r.key,
  attributes: r.attributes,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

function effectiveSchema(chain: Array<{ attribute_schema: Record<string, unknown> }>): Record<string, unknown> {
  const schemas = chain.map((c) => c.attribute_schema).filter((s) => Object.keys(s).length > 0);
  if (schemas.length === 0) return {};
  if (schemas.length === 1) return schemas[0]!;
  return { allOf: schemas };
}

const encodeCursor = (netId: string, elementId: string) => Buffer.from(JSON.stringify([netId, elementId])).toString('base64url');
function decodeCursor(cursor: string): [string, string] {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && isUuid(v[0]) && typeof v[1] === 'string') return [v[0], v[1]];
  } catch {
    /* fällt durch */
  }
  throw invalid('invalid cursor');
}
