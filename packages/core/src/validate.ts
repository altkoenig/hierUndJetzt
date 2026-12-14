import type { NetContent } from './model.js';

export interface ValidationIssue {
  elementId?: string;
  message: string;
}

/**
 * Prüft die strukturelle Konsistenz eines Netzes:
 * eindeutige IDs (Stellen, Transitionen und Kanten teilen sich einen Namensraum),
 * Kanten verbinden existierende Knoten, Bipartitheit, Kapazität ≥ Anfangsmarkierung,
 * Spezialkanten (Inhibitor/Reset/Read) führen von einer Stelle zu einer Transition.
 */
export function validateNet(net: NetContent): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const kinds = new Map<string, 'place' | 'transition' | 'arc'>();
  const register = (id: string, kind: 'place' | 'transition' | 'arc') => {
    if (kinds.has(id)) issues.push({ elementId: id, message: `duplicate element id "${id}"` });
    else kinds.set(id, kind);
  };
  for (const p of net.places) {
    register(p.id, 'place');
    if (p.capacity !== undefined && p.initialMarking > p.capacity)
      issues.push({ elementId: p.id, message: `initial marking ${p.initialMarking} exceeds capacity ${p.capacity}` });
  }
  for (const t of net.transitions) register(t.id, 'transition');
  for (const a of net.arcs) {
    register(a.id, 'arc');
    const s = kinds.get(a.source);
    const t = kinds.get(a.target);
    if (s === undefined || s === 'arc') issues.push({ elementId: a.id, message: `arc source "${a.source}" is not a place or transition` });
    if (t === undefined || t === 'arc') issues.push({ elementId: a.id, message: `arc target "${a.target}" is not a place or transition` });
    if (s && t && s !== 'arc' && t !== 'arc') {
      if (s === t) issues.push({ elementId: a.id, message: `arc connects two ${s}s (${a.source} -> ${a.target}); Petri nets are bipartite` });
      else if (a.kind !== 'normal' && s !== 'place')
        issues.push({ elementId: a.id, message: `${a.kind} arcs must lead from a place to a transition` });
    }
  }
  return issues;
}
