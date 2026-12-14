import { z } from 'zod';

/** Lokale Element-ID innerhalb eines Netzes (wie in PNML), z. B. "p1", "t_start". */
export const ElementIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^\S+$/, 'element ids must not contain whitespace');

export const PropertiesSchema = z.record(z.string(), z.unknown());

/** Grafische Information (Position etc.) – wird von der späteren Darstellungsschicht genutzt. */
export const GraphicsSchema = z.object({ x: z.number(), y: z.number() }).catchall(z.unknown());

export const ArcKindSchema = z.enum(['normal', 'inhibitor', 'reset', 'read']);
export type ArcKind = z.infer<typeof ArcKindSchema>;

export const PlaceSchema = z.object({
  id: ElementIdSchema,
  name: z.string().max(1000).optional(),
  initialMarking: z.number().int().min(0).default(0),
  capacity: z.number().int().min(1).optional(),
  properties: PropertiesSchema.optional(),
  graphics: GraphicsSchema.optional(),
});
export type Place = z.infer<typeof PlaceSchema>;
export type PlaceInput = z.input<typeof PlaceSchema>;

export const TransitionSchema = z.object({
  id: ElementIdSchema,
  name: z.string().max(1000).optional(),
  /** Schaltbedingung (z. B. für gefärbte Netze); wird nicht interpretiert. */
  guard: z.string().max(10000).optional(),
  properties: PropertiesSchema.optional(),
  graphics: GraphicsSchema.optional(),
});
export type Transition = z.infer<typeof TransitionSchema>;
export type TransitionInput = z.input<typeof TransitionSchema>;

export const ArcSchema = z.object({
  id: ElementIdSchema,
  source: ElementIdSchema,
  target: ElementIdSchema,
  weight: z.number().int().min(1).default(1),
  kind: ArcKindSchema.default('normal'),
  /** Kantenbeschriftung (z. B. Farb-Ausdruck); wird nicht interpretiert. */
  inscription: z.string().max(10000).optional(),
  properties: PropertiesSchema.optional(),
  graphics: GraphicsSchema.optional(),
});
export type Arc = z.infer<typeof ArcSchema>;
/** Bei Eingaben ist die Kanten-ID optional und wird sonst erzeugt. */
export const ArcInputSchema = ArcSchema.extend({ id: ElementIdSchema.optional() });
export type ArcInput = z.input<typeof ArcInputSchema>;

/** Grundtypen von Petri-Netzen (fester Kern des Metamodells, erweiterbar über net_types). */
export const BUILTIN_NET_TYPES = [
  { key: 'pt', name: 'Place/Transition net', description: 'Stellen/Transitions-Netz mit ganzzahligen Markierungen und Kantengewichten.' },
  { key: 'en', name: 'Elementary net', description: 'Bedingungs-/Ereignis-Netz (1-sicher, Kantengewicht 1).' },
  { key: 'colored', name: 'Colored Petri net', description: 'Gefärbtes Netz mit typisierten Marken, Guards und Kanten-Inschriften.' },
  { key: 'timed', name: 'Timed Petri net', description: 'Netz mit Zeitangaben an Transitionen oder Stellen.' },
  { key: 'stochastic', name: 'Stochastic Petri net', description: 'Netz mit stochastischen Schaltraten.' },
] as const;

export interface NetMetadata {
  id: string;
  name: string;
  description: string;
  netType: string;
  labels: string[];
  properties: Record<string, unknown>;
}

export interface NetContent {
  places: Place[];
  transitions: Transition[];
  arcs: Arc[];
}

export interface PetriNet extends NetMetadata, NetContent {}

export type ElementKind = 'place' | 'transition' | 'arc';
