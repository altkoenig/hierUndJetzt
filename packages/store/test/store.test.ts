import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PetriNetError } from '@petrinet/core';
import type { Store } from '../src/index.js';
import { openTestStore } from '../../../test-support/test-store.js';

let store: Store;
beforeAll(async () => {
  store = await openTestStore();
});
afterAll(async () => store.close());

const workflow = {
  name: 'Bestellprozess',
  description: 'Auftrag annehmen und versenden',
  labels: ['vertrieb', 'demo'],
  places: [{ id: 'start', initialMarking: 1 }, { id: 'mitte' }, { id: 'ende' }],
  transitions: [{ id: 'annehmen', name: 'Auftrag annehmen' }, { id: 'versenden' }],
  arcs: [
    { source: 'start', target: 'annehmen' },
    { source: 'annehmen', target: 'mitte' },
    { source: 'mitte', target: 'versenden' },
    { source: 'versenden', target: 'ende' },
  ],
};

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'OK';
  } catch (e) {
    return e instanceof PetriNetError ? e.code : String(e);
  }
};

describe('NetRepository', () => {
  it('creates, reads and analyzes a net', async () => {
    const { net, generatedArcIds } = await store.nets.createNet(workflow);
    expect(net.version).toBe(1);
    expect(net.statistics).toEqual({ places: 3, transitions: 2, arcs: 4, tokens: 1 });
    expect(net.structuralClasses).toContain('workflow_net');
    expect(generatedArcIds).toHaveLength(4);
    const full = await store.nets.getNet(net.id);
    expect(full.truncated).toBe(false);
    expect(full.transitions!.find((t) => t.id === 'annehmen')!.name).toBe('Auftrag annehmen');
  });

  it('applies changes with optimistic locking and records history', async () => {
    const { net } = await store.nets.createNet(workflow);
    const r = await store.nets.applyChanges(
      net.id,
      [
        { op: 'addTransition', id: 'stornieren' },
        { op: 'addArc', source: 'mitte', target: 'stornieren' },
        { op: 'addArc', source: 'stornieren', target: 'ende' },
      ],
      { expectedVersion: 1, comment: 'Storno' },
    );
    expect(r.net.version).toBe(2);
    expect(r.net.statistics.transitions).toBe(3);
    expect(r.net.structuralClasses).toContain('free_choice');
    expect(r.net.structuralClasses).not.toContain('marked_graph');
    expect(await code(store.nets.applyChanges(net.id, [{ op: 'removeNode', id: 'stornieren' }], { expectedVersion: 1 }))).toBe('CONFLICT');

    await store.nets.applyChanges(net.id, [{ op: 'removeNode', id: 'mitte' }]);
    const after = await store.nets.getNet(net.id);
    expect(after.arcs!.every((a) => a.source !== 'mitte' && a.target !== 'mitte')).toBe(true);
    expect(after.structuralClasses).not.toContain('workflow_net');

    const h = await store.nets.history(net.id);
    expect(h.items.map((i) => i.version)).toEqual([3, 2, 1]);
    expect(h.items[1]!.comment).toBe('Storno');
  });

  it('rejects invalid changes atomically', async () => {
    const { net } = await store.nets.createNet(workflow);
    expect(
      await code(store.nets.applyChanges(net.id, [{ op: 'addPlace', id: 'neu' }, { op: 'addArc', source: 'neu', target: 'start' }])),
    ).toBe('VALIDATION');
    const s = await store.nets.getSummary(net.id);
    expect(s.version).toBe(1);
    expect(s.statistics.places).toBe(3);
  });

  it('filters, searches and paginates', async () => {
    for (let i = 0; i < 5; i++) await store.nets.createNet({ name: `Massentest ${i}`, labels: ['bulk'], places: [{ id: 'p' }] });
    const page1 = await store.nets.listNets({ labels: ['bulk'], limit: 3 });
    expect(page1.items).toHaveLength(3);
    const page2 = await store.nets.listNets({ labels: ['bulk'], limit: 3, cursor: page1.nextCursor! });
    expect(page2.items).toHaveLength(2);
    expect(page2.nextCursor).toBeNull();
    expect(new Set([...page1.items, ...page2.items].map((n) => n.id)).size).toBe(5);

    const search = await store.nets.listNets({ text: 'bestellprozess' });
    expect(search.items.length).toBeGreaterThan(0);
    const wf = await store.nets.listNets({ structuralClasses: ['workflow_net', 'state_machine'] });
    expect(wf.items.every((n) => n.structuralClasses.includes('workflow_net'))).toBe(true);
  });

  it('pages through elements of a large net', async () => {
    const n = 1200;
    const places = Array.from({ length: n }, (_, i) => ({ id: `p${String(i).padStart(5, '0')}` }));
    const transitions = Array.from({ length: n - 1 }, (_, i) => ({ id: `t${i}` }));
    const arcs = transitions.flatMap((t, i) => [
      { source: places[i]!.id, target: t.id },
      { source: t.id, target: places[i + 1]!.id },
    ]);
    const { net } = await store.nets.createNet({ name: 'Kette', places, transitions, arcs });
    expect(net.structuralClasses).toContain('workflow_net');
    expect((await store.nets.getNet(net.id, { maxElements: 1000 })).truncated).toBe(true);
    let cursor: string | undefined;
    let count = 0;
    do {
      const page = await store.nets.listElements(net.id, 'place', { cursor, limit: 500 });
      count += page.items.length;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(count).toBe(n);
  });

  it('deletes nets', async () => {
    const { net } = await store.nets.createNet({ name: 'weg' });
    await store.nets.deleteNet(net.id);
    expect(await code(store.nets.getSummary(net.id))).toBe('NOT_FOUND');
  });
});

describe('MetaModelRepository', () => {
  it('defines a hierarchy, classifies with validated attributes and finds across nets', async () => {
    await store.meta.defineMetaClass({
      key: 'prozess',
      name: 'Geschäftsprozess',
      appliesTo: 'net',
      abstract: true,
      attributeSchema: { type: 'object', properties: { owner: { type: 'string' } }, required: ['owner'] },
    });
    const sub = await store.meta.defineMetaClass({
      key: 'prozess.vertrieb',
      name: 'Vertriebsprozess',
      parentKey: 'prozess',
      attributeSchema: { type: 'object', properties: { region: { enum: ['EU', 'US'] } } },
    });
    expect(sub.appliesTo).toBe('net');
    expect(sub.ancestors).toEqual(['prozess', 'prozess.vertrieb']);

    const { net } = await store.nets.createNet(workflow);
    expect(await code(store.meta.classify(net.id, undefined, 'prozess', { owner: 'x' }))).toBe('VALIDATION'); // abstrakt
    expect(await code(store.meta.classify(net.id, undefined, 'prozess.vertrieb', { region: 'EU' }))).toBe('VALIDATION'); // owner fehlt
    await store.meta.classify(net.id, undefined, 'prozess.vertrieb', { owner: 'Anna', region: 'EU' });

    const viaParent = await store.nets.listNets({ metaClass: 'prozess' });
    expect(viaParent.items.map((n) => n.id)).toContain(net.id);
    const byAttr = await store.nets.listNets({ metaClass: 'prozess', metaClassAttributes: { region: 'US' } });
    expect(byAttr.items).toHaveLength(0);

    await store.meta.defineMetaClass({ key: 'aktivitaet.manuell', name: 'Manuelle Aktivität', appliesTo: 'transition' });
    expect(await code(store.meta.classify(net.id, 'start', 'aktivitaet.manuell'))).toBe('VALIDATION'); // Stelle
    await store.meta.classify(net.id, 'annehmen', 'aktivitaet.manuell');
    const found = await store.meta.findClassified({ metaClass: 'aktivitaet.manuell' });
    expect(found.items).toEqual([expect.objectContaining({ netId: net.id, elementId: 'annehmen' })]);

    // Schemaänderung, die bestehende Daten verletzt, wird abgelehnt
    expect(
      await code(store.meta.updateMetaClass('prozess.vertrieb', { attributeSchema: { type: 'object', required: ['budget'] } })),
    ).toBe('CONFLICT');
    expect(await code(store.meta.deleteMetaClass('prozess'))).toBe('CONFLICT');

    // Entfernen des Elements entfernt seine Klassifikation
    await store.nets.applyChanges(net.id, [{ op: 'removeNode', id: 'annehmen' }]);
    expect((await store.meta.getClassifications(net.id, { elementId: 'annehmen' }))).toHaveLength(0);
  });
});
