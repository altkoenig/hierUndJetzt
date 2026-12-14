import { describe, expect, it } from 'vitest';
import {
  analyzeNet,
  applyOperations,
  contentToOperations,
  parsePnml,
  PetriNetError,
  toPnml,
  uuidv7,
  type NetContent,
} from '../src/index.js';

const empty: NetContent = { places: [], transitions: [], arcs: [] };

/** i -> t1 -> p -> t2 -> o : sequentielles Workflow-Netz */
const sequence = () =>
  applyOperations(
    empty,
    contentToOperations({
      places: [{ id: 'i', initialMarking: 1 }, { id: 'p' }, { id: 'o' }],
      transitions: [{ id: 't1' }, { id: 't2' }],
      arcs: [
        { source: 'i', target: 't1' },
        { source: 't1', target: 'p' },
        { source: 'p', target: 't2' },
        { source: 't2', target: 'o' },
      ],
    }),
  ).content;

describe('applyOperations', () => {
  it('builds a net and generates arc ids', () => {
    const net = sequence();
    expect(net.places).toHaveLength(3);
    expect(net.arcs.map((a) => a.id)).toContain('i__t1');
  });

  it('rejects non-bipartite arcs and duplicate ids with all issues', () => {
    try {
      applyOperations(empty, [
        { op: 'addPlace', id: 'p1' },
        { op: 'addPlace', id: 'p2' },
        { op: 'addArc', source: 'p1', target: 'p2' },
        { op: 'addPlace', id: 'p1' },
      ]);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(PetriNetError);
      expect((e as PetriNetError).code).toBe('VALIDATION');
    }
  });

  it('removing a node cascades to its arcs and reports the delta', () => {
    const r = applyOperations(sequence(), [{ op: 'removeNode', id: 'p' }]);
    expect(r.removedNodeIds).toEqual(['p']);
    expect(r.removedArcIds.sort()).toEqual(['p__t2', 't1__p']);
    expect(r.content.arcs).toHaveLength(2);
  });

  it('updates fields and clears optional ones with null', () => {
    const net = applyOperations(sequence(), [{ op: 'updatePlace', id: 'p', name: 'Mitte', capacity: 3 }]).content;
    const r = applyOperations(net, [{ op: 'updatePlace', id: 'p', capacity: null }]);
    expect(r.content.places.find((p) => p.id === 'p')).toMatchObject({ name: 'Mitte' });
    expect(r.content.places.find((p) => p.id === 'p')!.capacity).toBeUndefined();
    expect(r.upsertedNodes.map((n) => n.id)).toEqual(['p']);
  });

  it('rejects marking above capacity', () => {
    expect(() => applyOperations(empty, [{ op: 'addPlace', id: 'p', initialMarking: 5, capacity: 2 }])).toThrow(PetriNetError);
  });
});

describe('analyzeNet', () => {
  it('classifies a sequential workflow net', () => {
    const r = analyzeNet(sequence());
    expect(r.classes).toEqual(
      expect.arrayContaining(['ordinary', 'pure', 'state_machine', 'free_choice', 'workflow_net', 'connected', 'acyclic']),
    );
    expect(r.classes).not.toContain('strongly_connected');
    expect(r.classes).not.toContain('marked_graph'); // i hat keine Eingangstransition
    expect(r.sourcePlaces).toEqual(['i']);
    expect(r.statistics.tokens).toBe(1);
  });

  it('detects non-free-choice nets that are still asymmetric choice', () => {
    // p1 -> t1, p1 -> t2, p2 -> t2 : p1• = {t1,t2}, p2• = {t2} ⊆ p1• -> AC, aber nicht EFC/FC
    const net = applyOperations(
      empty,
      contentToOperations({
        places: [{ id: 'p1' }, { id: 'p2' }],
        transitions: [{ id: 't1' }, { id: 't2' }],
        arcs: [
          { source: 'p1', target: 't1' },
          { source: 'p1', target: 't2' },
          { source: 'p2', target: 't2' },
        ],
      }),
    ).content;
    const c = analyzeNet(net).classes;
    expect(c).toContain('asymmetric_choice');
    expect(c).not.toContain('extended_free_choice');
    expect(c).not.toContain('free_choice');
  });

  it('a cycle is strongly connected and not acyclic; weights break ordinariness', () => {
    const net = applyOperations(
      empty,
      contentToOperations({
        places: [{ id: 'p' }],
        transitions: [{ id: 't' }],
        arcs: [
          { source: 'p', target: 't', weight: 2 },
          { source: 't', target: 'p' },
        ],
      }),
    ).content;
    const c = analyzeNet(net).classes;
    expect(c).toContain('strongly_connected');
    expect(c).not.toContain('acyclic');
    expect(c).not.toContain('ordinary');
    expect(c).not.toContain('pure');
  });
});

describe('PNML', () => {
  it('round-trips a net', () => {
    const content = sequence();
    const xml = toPnml({ id: 'n1', name: 'Seq & Co', description: '', netType: 'pt', labels: [], properties: {}, ...content });
    const [imported] = parsePnml(xml);
    expect(imported!.name).toBe('Seq & Co');
    expect(imported!.places.find((p) => p.id === 'i')!.initialMarking).toBe(1);
    expect(imported!.arcs).toHaveLength(4);
    expect(imported!.netType).toBe('pt');
  });

  it('flattens pages and resolves reference nodes', () => {
    const xml = `<?xml version="1.0"?>
      <pnml xmlns="http://www.pnml.org/version-2009/grammar/pnml">
        <net id="n" type="http://www.pnml.org/version-2009/grammar/ptnet">
          <page id="pg1">
            <place id="p1"><initialMarking><text>2</text></initialMarking><graphics><position x="10" y="20"/></graphics></place>
            <page id="pg2">
              <referencePlace id="rp1" ref="p1"/>
              <transition id="t1"/>
              <arc id="a1" source="rp1" target="t1"><inscription><text>3</text></inscription></arc>
            </page>
          </page>
        </net>
      </pnml>`;
    const [net] = parsePnml(xml);
    expect(net!.places[0]).toMatchObject({ id: 'p1', initialMarking: 2, graphics: { x: 10, y: 20 } });
    expect(net!.arcs[0]).toMatchObject({ source: 'p1', target: 't1', weight: 3 });
  });
});

describe('uuidv7', () => {
  it('is time ordered', () => {
    const a = uuidv7(1000);
    const b = uuidv7(2000);
    expect(a < b).toBe(true);
    expect(a[14]).toBe('7');
  });
});
