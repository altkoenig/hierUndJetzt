import type { NetContent } from './model.js';

/**
 * Formale Netzklassen, die automatisch aus der Struktur abgeleitet werden.
 * Hierarchie (für gewöhnliche Netze): state_machine, marked_graph ⊂ free_choice
 * ⊂ extended_free_choice ⊂ asymmetric_choice.
 */
export const STRUCTURAL_CLASSES = {
  ordinary: 'Alle Kanten sind normale Kanten mit Gewicht 1.',
  pure: 'Keine Selbstschleifen (keine Stelle ist zugleich Vor- und Nachbereich derselben Transition).',
  state_machine: 'Gewöhnlich; jede Transition hat genau eine Eingangs- und eine Ausgangsstelle.',
  marked_graph: 'Gewöhnlich; jede Stelle hat genau eine Eingangs- und eine Ausgangstransition.',
  free_choice: 'Gewöhnlich; für jede Stelle p gilt |p•| ≤ 1 oder •(p•) = {p}.',
  extended_free_choice: 'Gewöhnlich; p1• ∩ p2• ≠ ∅ ⇒ p1• = p2•.',
  asymmetric_choice: 'Gewöhnlich; p1• ∩ p2• ≠ ∅ ⇒ p1• ⊆ p2• oder p2• ⊆ p1•.',
  workflow_net: 'Genau eine Quellstelle i und eine Senkenstelle o; jeder Knoten liegt auf einem Pfad von i nach o.',
  connected: 'Schwach zusammenhängend.',
  strongly_connected: 'Stark zusammenhängend.',
  acyclic: 'Enthält keinen gerichteten Zyklus.',
  uses_inhibitor_arcs: 'Enthält Inhibitorkanten.',
  uses_reset_arcs: 'Enthält Resetkanten.',
  uses_read_arcs: 'Enthält Lesekanten.',
} as const;
export type StructuralClass = keyof typeof STRUCTURAL_CLASSES;

export interface NetStatistics {
  places: number;
  transitions: number;
  arcs: number;
  tokens: number;
}

export interface AnalysisResult {
  classes: StructuralClass[];
  statistics: NetStatistics;
  sourcePlaces: string[];
  sinkPlaces: string[];
  /** Transitionen ohne Vorbereich (immer aktiviert) bzw. ohne Nachbereich. */
  sourceTransitions: string[];
  sinkTransitions: string[];
  isolatedNodes: string[];
}

const subset = (a: Set<string>, b: Set<string>) => {
  if (a.size > b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
};
const intersects = (a: Set<string>, b: Set<string>) => {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (large.has(x)) return true;
  return false;
};

/** Breitensuche über die Adjazenzliste; liefert die Menge erreichbarer Knoten. */
function reach(start: string[], adj: Map<string, Set<string>>): Set<string> {
  const seen = new Set(start);
  const queue = [...start];
  for (let i = 0; i < queue.length; i++) {
    for (const n of adj.get(queue[i]!) ?? []) {
      if (!seen.has(n)) {
        seen.add(n);
        queue.push(n);
      }
    }
  }
  return seen;
}

/** Strukturanalyse in O(P + T + A) bis auf die Choice-Klassen (paarweise über gemeinsame Transitionen). */
export function analyzeNet(net: NetContent): AnalysisResult {
  const placeIds = net.places.map((p) => p.id);
  const transitionIds = net.transitions.map((t) => t.id);
  const nodes = [...placeIds, ...transitionIds];
  const pre = new Map<string, Set<string>>(nodes.map((n) => [n, new Set()]));
  const post = new Map<string, Set<string>>(nodes.map((n) => [n, new Set()]));
  const undirected = new Map<string, Set<string>>(nodes.map((n) => [n, new Set()]));
  let ordinary = true;
  let pure = true;
  const kinds = new Set<string>();

  for (const a of net.arcs) {
    kinds.add(a.kind);
    if (a.kind !== 'normal' || a.weight !== 1) ordinary = false;
    // Für die Strukturklassen zählen nur Fluss-Kanten (normal); Spezialkanten verändern die Klasse
    // über "ordinary" bereits.
    if (a.kind !== 'normal') continue;
    post.get(a.source)?.add(a.target);
    pre.get(a.target)?.add(a.source);
    undirected.get(a.source)?.add(a.target);
    undirected.get(a.target)?.add(a.source);
  }
  for (const t of transitionIds) if (intersects(pre.get(t)!, post.get(t)!)) pure = false;

  const classes: StructuralClass[] = [];
  const statistics: NetStatistics = {
    places: placeIds.length,
    transitions: transitionIds.length,
    arcs: net.arcs.length,
    tokens: net.places.reduce((s, p) => s + p.initialMarking, 0),
  };
  const sourcePlaces = placeIds.filter((p) => pre.get(p)!.size === 0);
  const sinkPlaces = placeIds.filter((p) => post.get(p)!.size === 0);
  const result: AnalysisResult = {
    classes,
    statistics,
    sourcePlaces,
    sinkPlaces,
    sourceTransitions: transitionIds.filter((t) => pre.get(t)!.size === 0),
    sinkTransitions: transitionIds.filter((t) => post.get(t)!.size === 0),
    isolatedNodes: nodes.filter((n) => undirected.get(n)!.size === 0),
  };
  if (nodes.length === 0) return result;

  if (kinds.has('inhibitor')) classes.push('uses_inhibitor_arcs');
  if (kinds.has('reset')) classes.push('uses_reset_arcs');
  if (kinds.has('read')) classes.push('uses_read_arcs');
  if (pure) classes.push('pure');

  if (ordinary) {
    classes.push('ordinary');
    if (transitionIds.every((t) => pre.get(t)!.size === 1 && post.get(t)!.size === 1)) classes.push('state_machine');
    if (placeIds.every((p) => pre.get(p)!.size === 1 && post.get(p)!.size === 1)) classes.push('marked_graph');

    let fc = true;
    let efc = true;
    let ac = true;
    // Paare von Stellen mit gemeinsamer Nachtransition: über die Vorbereiche der Transitionen.
    for (const t of transitionIds) {
      const inputs = [...pre.get(t)!];
      if (inputs.length > 1) {
        for (const p of inputs) if (post.get(p)!.size > 1) fc = false;
      }
      for (let i = 0; i < inputs.length && (efc || ac); i++) {
        for (let j = i + 1; j < inputs.length; j++) {
          const a = post.get(inputs[i]!)!;
          const b = post.get(inputs[j]!)!;
          if (a.size !== b.size || !subset(a, b)) efc = false;
          if (!subset(a, b) && !subset(b, a)) ac = false;
        }
      }
    }
    if (fc) classes.push('free_choice');
    if (efc) classes.push('extended_free_choice');
    if (ac) classes.push('asymmetric_choice');
  }

  // Zusammenhang
  const first = nodes[0]!;
  const weak = reach([first], undirected).size === nodes.length;
  if (weak) classes.push('connected');
  const strong = weak && reach([first], post).size === nodes.length && reach([first], pre).size === nodes.length;
  if (strong) classes.push('strongly_connected');

  // Workflow-Netz (van der Aalst)
  if (sourcePlaces.length === 1 && sinkPlaces.length === 1) {
    const fromSource = reach(sourcePlaces, post);
    const toSink = reach(sinkPlaces, pre);
    if (nodes.every((n) => fromSource.has(n) && toSink.has(n))) classes.push('workflow_net');
  }

  // Azyklizität (Kahn)
  const indeg = new Map(nodes.map((n) => [n, pre.get(n)!.size]));
  const queue = nodes.filter((n) => indeg.get(n) === 0);
  let visited = 0;
  for (let i = 0; i < queue.length; i++) {
    visited++;
    for (const m of post.get(queue[i]!)!) {
      const d = indeg.get(m)! - 1;
      indeg.set(m, d);
      if (d === 0) queue.push(m);
    }
  }
  if (visited === nodes.length) classes.push('acyclic');

  return result;
}
