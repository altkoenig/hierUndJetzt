import { XMLParser } from 'fast-xml-parser';
import type { Arc, ArcKind, PetriNet, Place, Transition } from './model.js';
import { invalid } from './errors.js';

/** Ergebnis eines PNML-Imports für ein einzelnes <net>-Element. */
export interface ImportedNet {
  pnmlId: string;
  name: string;
  netType: string;
  places: Place[];
  transitions: Transition[];
  arcs: Arc[];
  warnings: string[];
}

const NET_TYPE_BY_URI: Array<[RegExp, string]> = [
  [/ptnet/i, 'pt'],
  [/symmetricnet|highlevelnet|hlpn|colou?red/i, 'colored'],
  [/timed/i, 'timed'],
  [/stochastic|gspn/i, 'stochastic'],
];

const PNML_TYPE_BY_NET_TYPE: Record<string, string> = {
  pt: 'http://www.pnml.org/version-2009/grammar/ptnet',
  colored: 'http://www.pnml.org/version-2009/grammar/symmetricnet',
};

type XmlNode = Record<string, unknown>;
const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const textOf = (v: unknown): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string' || typeof v === 'number') return String(v).trim();
  const node = v as XmlNode;
  if ('text' in node) return textOf(node.text);
  if ('#text' in node) return textOf(node['#text']);
  return undefined;
};
const graphicsOf = (v: unknown): Place['graphics'] => {
  const pos = (v as XmlNode | undefined)?.position as XmlNode | undefined;
  if (!pos) return undefined;
  const x = Number(pos['@_x']);
  const y = Number(pos['@_y']);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : undefined;
};

/** Importiert alle Netze eines PNML-Dokuments. Seiten (pages) werden flachgeklopft. */
export function parsePnml(xml: string): ImportedNet[] {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    parseTagValue: false,
    parseAttributeValue: false,
    removeNSPrefix: true,
    isArray: (name) => ['net', 'page', 'place', 'transition', 'arc', 'referencePlace', 'referenceTransition'].includes(name),
  });
  let doc: XmlNode;
  try {
    doc = parser.parse(xml) as XmlNode;
  } catch (e) {
    throw invalid(`invalid PNML XML: ${(e as Error).message}`);
  }
  const root = doc.pnml as XmlNode | undefined;
  if (!root) throw invalid('PNML document has no <pnml> root element');
  const nets = asArray(root.net as XmlNode[]);
  if (nets.length === 0) throw invalid('PNML document contains no <net>');

  return nets.map((net, i) => {
    const warnings: string[] = [];
    const typeUri = String(net['@_type'] ?? '');
    const netType = NET_TYPE_BY_URI.find(([re]) => re.test(typeUri))?.[1] ?? 'pt';
    const places: Place[] = [];
    const transitions: Transition[] = [];
    const arcs: Arc[] = [];
    const refs = new Map<string, string>(); // Referenzknoten -> referenzierter Knoten

    const visit = (container: XmlNode) => {
      for (const p of asArray(container.place as XmlNode[])) {
        const marking = textOf(p.initialMarking);
        const m = marking === undefined || marking === '' ? 0 : Number(marking);
        const place: Place = { id: String(p['@_id']), initialMarking: 0 };
        const name = textOf(p.name);
        if (name) place.name = name;
        if (Number.isInteger(m) && m >= 0) place.initialMarking = m;
        else {
          warnings.push(`place ${place.id}: non-numeric initial marking "${marking}" kept in properties.pnmlInitialMarking`);
          place.properties = { pnmlInitialMarking: marking };
        }
        const capacity = textOf(p.capacity);
        if (capacity && Number(capacity) > 0) place.capacity = Number(capacity);
        const g = graphicsOf(p.graphics);
        if (g) place.graphics = g;
        places.push(place);
      }
      for (const t of asArray(container.transition as XmlNode[])) {
        const transition: Transition = { id: String(t['@_id']) };
        const name = textOf(t.name);
        if (name) transition.name = name;
        const guard = textOf(t.condition);
        if (guard) transition.guard = guard;
        const g = graphicsOf(t.graphics);
        if (g) transition.graphics = g;
        transitions.push(transition);
      }
      for (const r of [...asArray(container.referencePlace as XmlNode[]), ...asArray(container.referenceTransition as XmlNode[])]) {
        refs.set(String(r['@_id']), String(r['@_ref']));
      }
      for (const a of asArray(container.arc as XmlNode[])) {
        const inscription = textOf(a.inscription);
        const weight = inscription !== undefined && /^\d+$/.test(inscription) ? Number(inscription) : 1;
        const typeValue = String((a.type as XmlNode | undefined)?.['@_value'] ?? 'normal').toLowerCase();
        const kind: ArcKind = (['inhibitor', 'reset', 'read'] as const).find((k) => typeValue.includes(k)) ?? 'normal';
        const arc: Arc = { id: String(a['@_id']), source: String(a['@_source']), target: String(a['@_target']), weight: Math.max(1, weight), kind };
        if (inscription !== undefined && !/^\d+$/.test(inscription)) arc.inscription = inscription;
        arcs.push(arc);
      }
      for (const page of asArray(container.page as XmlNode[])) visit(page);
    };
    visit(net);

    // Referenzknoten auf die echten Knoten auflösen (auch transitiv).
    const resolve = (id: string) => {
      let cur = id;
      for (let guard = 0; refs.has(cur) && guard < 100; guard++) cur = refs.get(cur)!;
      return cur;
    };
    if (refs.size) {
      warnings.push(`${refs.size} reference node(s) resolved; page structure is flattened`);
      for (const a of arcs) {
        a.source = resolve(a.source);
        a.target = resolve(a.target);
      }
    }
    return {
      pnmlId: String(net['@_id'] ?? `net${i + 1}`),
      name: textOf(net.name) ?? String(net['@_id'] ?? `Imported net ${i + 1}`),
      netType,
      places,
      transitions,
      arcs,
      warnings,
    };
  });
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const textEl = (tag: string, value: string | number | undefined, indent: string) =>
  value === undefined ? '' : `${indent}<${tag}><text>${esc(String(value))}</text></${tag}>\n`;
const graphicsEl = (g: Place['graphics'], indent: string) =>
  g ? `${indent}<graphics><position x="${g.x}" y="${g.y}"/></graphics>\n` : '';

/** Exportiert ein Netz als PNML 2009 (eine Seite). Spezialkanten werden über <type value=".."/> markiert. */
export function toPnml(net: PetriNet): string {
  const type = PNML_TYPE_BY_NET_TYPE[net.netType] ?? PNML_TYPE_BY_NET_TYPE.pt!;
  const i3 = '      ';
  const i4 = '        ';
  let out = '<?xml version="1.0" encoding="UTF-8"?>\n<pnml xmlns="http://www.pnml.org/version-2009/grammar/pnml">\n';
  out += `  <net id="${esc(net.id)}" type="${type}">\n`;
  out += textEl('name', net.name, '    ');
  out += '    <page id="page1">\n';
  for (const p of net.places) {
    out += `${i3}<place id="${esc(p.id)}">\n`;
    out += textEl('name', p.name, i4);
    if (p.initialMarking > 0) out += textEl('initialMarking', p.initialMarking, i4);
    out += textEl('capacity', p.capacity, i4);
    out += graphicsEl(p.graphics, i4);
    out += `${i3}</place>\n`;
  }
  for (const t of net.transitions) {
    out += `${i3}<transition id="${esc(t.id)}">\n`;
    out += textEl('name', t.name, i4);
    out += textEl('condition', t.guard, i4);
    out += graphicsEl(t.graphics, i4);
    out += `${i3}</transition>\n`;
  }
  for (const a of net.arcs) {
    out += `${i3}<arc id="${esc(a.id)}" source="${esc(a.source)}" target="${esc(a.target)}">\n`;
    out += textEl('inscription', a.inscription ?? (a.weight !== 1 ? a.weight : undefined), i4);
    if (a.kind !== 'normal') out += `${i4}<type value="${a.kind}"/>\n`;
    out += `${i3}</arc>\n`;
  }
  out += '    </page>\n  </net>\n</pnml>\n';
  return out;
}
