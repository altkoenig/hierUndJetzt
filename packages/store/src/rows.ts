import type { Arc, NetContent, Place, Transition } from '@petrinet/core';

export interface NodeRow {
  id: string;
  kind: 'place' | 'transition';
  name: string | null;
  initial_marking: number | null;
  capacity: number | null;
  guard: string | null;
  properties: Record<string, unknown> | null;
  graphics: Place['graphics'] | null;
}

export interface ArcRow {
  id: string;
  source: string;
  target: string;
  weight: number;
  kind: Arc['kind'];
  inscription: string | null;
  properties: Record<string, unknown> | null;
  graphics: Arc['graphics'] | null;
}

export interface NetRow {
  id: string;
  name: string;
  description: string;
  net_type: string;
  labels: string[];
  properties: Record<string, unknown>;
  structural_classes: string[];
  place_count: number;
  transition_count: number;
  arc_count: number;
  token_count: number | string | bigint;
  version: number;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface NetSummary {
  id: string;
  name: string;
  description: string;
  netType: string;
  labels: string[];
  properties: Record<string, unknown>;
  structuralClasses: string[];
  statistics: { places: number; transitions: number; arcs: number; tokens: number };
  version: number;
  createdAt: string;
  updatedAt: string;
}

export const iso = (d: Date | string) => (d instanceof Date ? d : new Date(d)).toISOString();

export function toNetSummary(r: NetRow): NetSummary {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    netType: r.net_type,
    labels: r.labels,
    properties: r.properties,
    structuralClasses: r.structural_classes,
    statistics: {
      places: r.place_count,
      transitions: r.transition_count,
      arcs: r.arc_count,
      tokens: Number(r.token_count),
    },
    version: r.version,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

/** Entfernt null-Felder, damit Domänenobjekte nur gesetzte optionale Felder enthalten. */
function compact<T extends object>(o: Record<string, unknown>): T {
  for (const k of Object.keys(o)) if (o[k] === null || o[k] === undefined) delete o[k];
  return o as T;
}

export function rowToPlace(r: NodeRow): Place {
  return compact<Place>({
    id: r.id,
    name: r.name,
    initialMarking: r.initial_marking ?? 0,
    capacity: r.capacity,
    properties: r.properties,
    graphics: r.graphics,
  });
}

export function rowToTransition(r: NodeRow): Transition {
  return compact<Transition>({ id: r.id, name: r.name, guard: r.guard, properties: r.properties, graphics: r.graphics });
}

export function rowToArc(r: ArcRow): Arc {
  return compact<Arc>({
    id: r.id,
    source: r.source,
    target: r.target,
    weight: r.weight,
    kind: r.kind,
    inscription: r.inscription,
    properties: r.properties,
    graphics: r.graphics,
  });
}

export function nodeToRow(n: Place | Transition, kind: 'place' | 'transition'): NodeRow {
  const p = n as Partial<Place>;
  const t = n as Partial<Transition>;
  return {
    id: n.id,
    kind,
    name: n.name ?? null,
    initial_marking: kind === 'place' ? (p.initialMarking ?? 0) : null,
    capacity: kind === 'place' ? (p.capacity ?? null) : null,
    guard: kind === 'transition' ? (t.guard ?? null) : null,
    properties: n.properties ?? null,
    graphics: n.graphics ?? null,
  };
}

export function arcToRow(a: Arc): ArcRow {
  return {
    id: a.id,
    source: a.source,
    target: a.target,
    weight: a.weight,
    kind: a.kind,
    inscription: a.inscription ?? null,
    properties: a.properties ?? null,
    graphics: a.graphics ?? null,
  };
}

export function rowsToContent(nodes: NodeRow[], arcs: ArcRow[]): NetContent {
  return {
    places: nodes.filter((n) => n.kind === 'place').map(rowToPlace),
    transitions: nodes.filter((n) => n.kind === 'transition').map(rowToTransition),
    arcs: arcs.map(rowToArc),
  };
}
