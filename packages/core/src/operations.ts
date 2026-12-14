import { z } from 'zod';
import {
  ArcInputSchema,
  ArcKindSchema,
  ElementIdSchema,
  GraphicsSchema,
  PlaceSchema,
  PropertiesSchema,
  TransitionSchema,
  type Arc,
  type NetContent,
  type Place,
  type Transition,
} from './model.js';
import { invalid } from './errors.js';
import { validateNet } from './validate.js';

/**
 * Änderungsoperationen auf dem Inhalt eines Netzes. Sie sind die einzige Schreibschnittstelle
 * für Netzinhalte und werden im Änderungsprotokoll (net_changes) persistiert.
 * Update-Operationen ersetzen nur die angegebenen Felder; `null` entfernt optionale Felder.
 */
export const OperationSchema = z.discriminatedUnion('op', [
  PlaceSchema.extend({ op: z.literal('addPlace') }),
  TransitionSchema.extend({ op: z.literal('addTransition') }),
  ArcInputSchema.extend({ op: z.literal('addArc') }),
  z.object({
    op: z.literal('updatePlace'),
    id: ElementIdSchema,
    name: z.string().max(1000).nullable().optional(),
    initialMarking: z.number().int().min(0).optional(),
    capacity: z.number().int().min(1).nullable().optional(),
    properties: PropertiesSchema.nullable().optional(),
    graphics: GraphicsSchema.nullable().optional(),
  }),
  z.object({
    op: z.literal('updateTransition'),
    id: ElementIdSchema,
    name: z.string().max(1000).nullable().optional(),
    guard: z.string().max(10000).nullable().optional(),
    properties: PropertiesSchema.nullable().optional(),
    graphics: GraphicsSchema.nullable().optional(),
  }),
  z.object({
    op: z.literal('updateArc'),
    id: ElementIdSchema,
    weight: z.number().int().min(1).optional(),
    kind: ArcKindSchema.optional(),
    inscription: z.string().max(10000).nullable().optional(),
    properties: PropertiesSchema.nullable().optional(),
    graphics: GraphicsSchema.nullable().optional(),
  }),
  z.object({ op: z.literal('removeNode'), id: ElementIdSchema }),
  z.object({ op: z.literal('removeArc'), id: ElementIdSchema }),
]);
export type Operation = z.infer<typeof OperationSchema>;
export type OperationInput = z.input<typeof OperationSchema>;

/** Ergebnis von applyOperations: neuer Inhalt plus Delta für eine effiziente Persistierung. */
export interface ApplyResult {
  content: NetContent;
  /** Knoten (Stellen/Transitionen), die neu sind oder geändert wurden. */
  upsertedNodes: Array<Place | Transition>;
  upsertedArcs: Arc[];
  removedNodeIds: string[];
  /** Explizit oder implizit (über entfernte Knoten) entfernte Kanten. */
  removedArcIds: string[];
  /** Kanonische Operationen (mit erzeugten Kanten-IDs), wie sie protokolliert werden. */
  operations: Operation[];
}

function setOptional<T extends object, K extends keyof T>(target: T, key: K, value: T[K] | null | undefined) {
  if (value === undefined) return;
  if (value === null) delete target[key];
  else target[key] = value;
}

/**
 * Wendet Operationen atomar auf eine Kopie des Netzinhalts an und validiert das Ergebnis.
 * Wirft PetriNetError('VALIDATION') mit allen gefundenen Problemen.
 */
export function applyOperations(current: NetContent, ops: readonly OperationInput[]): ApplyResult {
  const places = new Map(current.places.map((p) => [p.id, { ...p }]));
  const transitions = new Map(current.transitions.map((t) => [t.id, { ...t }]));
  const arcs = new Map(current.arcs.map((a) => [a.id, { ...a }]));
  const touchedNodes = new Set<string>();
  const touchedArcs = new Set<string>();
  const removedNodes = new Set<string>();
  const removedArcs = new Set<string>();
  const canonical: Operation[] = [];
  const errors: string[] = [];
  const exists = (id: string) => places.has(id) || transitions.has(id) || arcs.has(id);
  // Adjazenzindex Knoten -> Kanten, damit removeNode nicht alle Kanten durchsuchen muss.
  const arcsByNode = new Map<string, Set<string>>();
  const link = (a: Arc) => {
    for (const n of [a.source, a.target]) {
      let set = arcsByNode.get(n);
      if (!set) arcsByNode.set(n, (set = new Set()));
      set.add(a.id);
    }
  };
  const unlink = (a: Arc) => {
    arcsByNode.get(a.source)?.delete(a.id);
    arcsByNode.get(a.target)?.delete(a.id);
  };
  for (const a of arcs.values()) link(a);

  ops.forEach((raw, index) => {
    const parsed = OperationSchema.safeParse(raw);
    if (!parsed.success) {
      errors.push(`operation #${index}: ${z.prettifyError(parsed.error)}`);
      return;
    }
    const op = parsed.data;
    const fail = (msg: string) => errors.push(`operation #${index} (${op.op} ${'id' in op ? op.id ?? '' : ''}): ${msg}`);
    switch (op.op) {
      case 'addPlace':
      case 'addTransition': {
        if (exists(op.id)) return fail('element id already exists');
        const { op: _op, ...node } = op;
        if (op.op === 'addPlace') places.set(op.id, node as Place);
        else transitions.set(op.id, node as Transition);
        touchedNodes.add(op.id);
        removedNodes.delete(op.id);
        canonical.push(op);
        return;
      }
      case 'addArc': {
        const { op: _op, ...input } = op;
        let id = input.id;
        if (id === undefined) {
          const base = `${input.source}__${input.target}`;
          id = base;
          for (let n = 2; exists(id); n++) id = `${base}__${n}`;
        } else if (exists(id)) return fail('element id already exists');
        const arc: Arc = { ...input, id };
        arcs.set(id, arc);
        link(arc);
        touchedArcs.add(id);
        removedArcs.delete(id);
        canonical.push({ ...op, id });
        return;
      }
      case 'updatePlace': {
        const p = places.get(op.id);
        if (!p) return fail('place not found');
        if (op.initialMarking !== undefined) p.initialMarking = op.initialMarking;
        setOptional(p, 'name', op.name);
        setOptional(p, 'capacity', op.capacity);
        setOptional(p, 'properties', op.properties);
        setOptional(p, 'graphics', op.graphics);
        touchedNodes.add(op.id);
        canonical.push(op);
        return;
      }
      case 'updateTransition': {
        const t = transitions.get(op.id);
        if (!t) return fail('transition not found');
        setOptional(t, 'name', op.name);
        setOptional(t, 'guard', op.guard);
        setOptional(t, 'properties', op.properties);
        setOptional(t, 'graphics', op.graphics);
        touchedNodes.add(op.id);
        canonical.push(op);
        return;
      }
      case 'updateArc': {
        const a = arcs.get(op.id);
        if (!a) return fail('arc not found');
        if (op.weight !== undefined) a.weight = op.weight;
        if (op.kind !== undefined) a.kind = op.kind;
        setOptional(a, 'inscription', op.inscription);
        setOptional(a, 'properties', op.properties);
        setOptional(a, 'graphics', op.graphics);
        touchedArcs.add(op.id);
        canonical.push(op);
        return;
      }
      case 'removeNode': {
        if (!places.delete(op.id) && !transitions.delete(op.id)) return fail('node not found');
        touchedNodes.delete(op.id);
        removedNodes.add(op.id);
        for (const arcId of [...(arcsByNode.get(op.id) ?? [])]) {
          unlink(arcs.get(arcId)!);
          arcs.delete(arcId);
          touchedArcs.delete(arcId);
          removedArcs.add(arcId);
        }
        arcsByNode.delete(op.id);
        canonical.push(op);
        return;
      }
      case 'removeArc': {
        const a = arcs.get(op.id);
        if (!a) return fail('arc not found');
        unlink(a);
        arcs.delete(op.id);
        touchedArcs.delete(op.id);
        removedArcs.add(op.id);
        canonical.push(op);
        return;
      }
    }
  });

  if (errors.length) throw invalid(`${errors.length} invalid operation(s)`, errors);

  const content: NetContent = {
    places: [...places.values()],
    transitions: [...transitions.values()],
    arcs: [...arcs.values()],
  };
  const issues = validateNet(content);
  if (issues.length) throw invalid('resulting net is inconsistent', issues);

  return {
    content,
    upsertedNodes: [...touchedNodes].map((id) => places.get(id) ?? transitions.get(id)!),
    upsertedArcs: [...touchedArcs].map((id) => arcs.get(id)!),
    removedNodeIds: [...removedNodes],
    removedArcIds: [...removedArcs],
    operations: canonical,
  };
}

/** Erzeugt Add-Operationen für einen vollständigen Netzinhalt (z. B. beim Anlegen/Import). */
export function contentToOperations(content: {
  places?: readonly unknown[];
  transitions?: readonly unknown[];
  arcs?: readonly unknown[];
}): OperationInput[] {
  return [
    ...(content.places ?? []).map((p) => ({ ...(p as object), op: 'addPlace' }) as OperationInput),
    ...(content.transitions ?? []).map((t) => ({ ...(t as object), op: 'addTransition' }) as OperationInput),
    ...(content.arcs ?? []).map((a) => ({ ...(a as object), op: 'addArc' }) as OperationInput),
  ];
}
