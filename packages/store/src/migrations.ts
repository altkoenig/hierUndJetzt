import type { Database } from './db.js';
import { BUILTIN_NET_TYPES } from '@petrinet/core';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Schema-Migrationen. Nur anhängen, niemals bestehende ändern.
 *
 * Designentscheidungen für große Datenmengen:
 * - Netzelemente sind normalisiert (nodes, arcs) statt als ein JSON-Blob gespeichert:
 *   netzübergreifende Abfragen, inkrementelle Änderungen und Paging großer Netze.
 * - Zusammengesetzte Primärschlüssel (net_id, id) clustern Elemente eines Netzes.
 * - Abgeleitete Kennzahlen (structural_classes, *_count) werden beim Schreiben
 *   materialisiert und sind per GIN/B-Tree-Index filterbar.
 * - UUIDv7 als Netz-ID: zeitlich sortiert -> Keyset-Pagination und Index-Lokalität.
 * - Änderungsprotokoll (net_changes) speichert Operationen statt Vollkopien.
 */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial schema',
    sql: `
CREATE TABLE net_types (
  key          text PRIMARY KEY,
  name         text NOT NULL,
  description  text NOT NULL DEFAULT '',
  builtin      boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE nets (
  id                 uuid PRIMARY KEY,
  name               text NOT NULL,
  description        text NOT NULL DEFAULT '',
  net_type           text NOT NULL REFERENCES net_types(key),
  labels             text[] NOT NULL DEFAULT '{}',
  properties         jsonb NOT NULL DEFAULT '{}',
  structural_classes text[] NOT NULL DEFAULT '{}',
  place_count        integer NOT NULL DEFAULT 0,
  transition_count   integer NOT NULL DEFAULT 0,
  arc_count          integer NOT NULL DEFAULT 0,
  token_count        bigint NOT NULL DEFAULT 0,
  version            integer NOT NULL DEFAULT 1,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  search             tsvector GENERATED ALWAYS AS (to_tsvector('simple', name || ' ' || description)) STORED
);
CREATE INDEX nets_net_type_idx  ON nets (net_type, id DESC);
CREATE INDEX nets_labels_idx    ON nets USING gin (labels);
CREATE INDEX nets_classes_idx   ON nets USING gin (structural_classes);
CREATE INDEX nets_search_idx    ON nets USING gin (search);
CREATE INDEX nets_properties_idx ON nets USING gin (properties jsonb_path_ops);

-- Stellen und Transitionen in einer Tabelle, damit Kanten per Fremdschlüssel abgesichert sind.
CREATE TABLE nodes (
  net_id           uuid NOT NULL REFERENCES nets(id) ON DELETE CASCADE,
  id               text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('place', 'transition')),
  name             text,
  initial_marking  integer CHECK (initial_marking >= 0),
  capacity         integer CHECK (capacity >= 1),
  guard            text,
  properties       jsonb,
  graphics         jsonb,
  PRIMARY KEY (net_id, id),
  CHECK (kind = 'place' OR (initial_marking IS NULL AND capacity IS NULL)),
  CHECK (kind = 'transition' OR guard IS NULL)
);
CREATE INDEX nodes_kind_idx ON nodes (net_id, kind, id);

CREATE TABLE arcs (
  net_id       uuid NOT NULL,
  id           text NOT NULL,
  source       text NOT NULL,
  target       text NOT NULL,
  weight       integer NOT NULL DEFAULT 1 CHECK (weight >= 1),
  kind         text NOT NULL DEFAULT 'normal' CHECK (kind IN ('normal', 'inhibitor', 'reset', 'read')),
  inscription  text,
  properties   jsonb,
  graphics     jsonb,
  PRIMARY KEY (net_id, id),
  FOREIGN KEY (net_id) REFERENCES nets(id) ON DELETE CASCADE,
  FOREIGN KEY (net_id, source) REFERENCES nodes(net_id, id) ON DELETE CASCADE,
  FOREIGN KEY (net_id, target) REFERENCES nodes(net_id, id) ON DELETE CASCADE
);
CREATE INDEX arcs_source_idx ON arcs (net_id, source);
CREATE INDEX arcs_target_idx ON arcs (net_id, target);

CREATE TABLE net_changes (
  net_id      uuid NOT NULL REFERENCES nets(id) ON DELETE CASCADE,
  version     integer NOT NULL,
  comment     text,
  operations  jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (net_id, version)
);

-- Frei definierbares Metamodell: Metaklassen mit Vererbung und JSON-Schema für Attribute.
CREATE TABLE meta_classes (
  id                uuid PRIMARY KEY,
  key               text NOT NULL UNIQUE,
  name              text NOT NULL,
  description       text NOT NULL DEFAULT '',
  parent_id         uuid REFERENCES meta_classes(id) ON DELETE RESTRICT,
  applies_to        text NOT NULL CHECK (applies_to IN ('net', 'place', 'transition', 'arc')),
  attribute_schema  jsonb NOT NULL DEFAULT '{}',
  abstract          boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX meta_classes_parent_idx ON meta_classes (parent_id);

-- Zuordnung Netz bzw. Netzelement -> Metaklasse. element_id '' = das Netz selbst.
CREATE TABLE classifications (
  net_id         uuid NOT NULL REFERENCES nets(id) ON DELETE CASCADE,
  element_id     text NOT NULL DEFAULT '',
  meta_class_id  uuid NOT NULL REFERENCES meta_classes(id) ON DELETE RESTRICT,
  attributes     jsonb NOT NULL DEFAULT '{}',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (net_id, element_id, meta_class_id)
);
CREATE INDEX classifications_meta_idx  ON classifications (meta_class_id, net_id);
CREATE INDEX classifications_attrs_idx ON classifications USING gin (attributes jsonb_path_ops);
`,
  },
];

/** Führt ausstehende Migrationen aus. Idempotent; per Advisory-Lock gegen parallele Starts geschützt. */
export async function migrate(db: Database): Promise<number[]> {
  return db.transaction(async (tx) => {
    if (db.dialect === 'postgres') await tx.query('SELECT pg_advisory_xact_lock(724519001)');
    await tx.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const { rows } = await tx.query<{ version: number }>('SELECT version FROM schema_migrations');
    const applied = new Set(rows.map((r) => r.version));
    const done: number[] = [];
    for (const m of MIGRATIONS) {
      if (applied.has(m.version)) continue;
      for (const stmt of splitStatements(m.sql)) await tx.query(stmt);
      await tx.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [m.version, m.name]);
      done.push(m.version);
    }
    for (const t of BUILTIN_NET_TYPES) {
      await tx.query(
        `INSERT INTO net_types (key, name, description, builtin) VALUES ($1, $2, $3, true)
         ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, builtin = true`,
        [t.key, t.name, t.description],
      );
    }
    return done;
  });
}

/** Einfache Aufteilung an Semikolons am Zeilenende (Migrationen enthalten keine Funktionen mit Semikolons). */
function splitStatements(sql: string): string[] {
  return sql
    .replace(/^\s*--.*$/gm, '')
    .split(/;\s*$/m)
    .map((s) => s.trim())
    .filter(Boolean);
}
