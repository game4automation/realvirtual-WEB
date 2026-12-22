// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2665 P3 / plan-2673: inspector-component-groups (orchestrator option A, 06.12.).
 * Exercise the real registry and InspectorComponentList without a DOM. As in
 * connect-write-seat-ui.node.test.ts, server rendering reads the client store snapshot.
 * The small hook adapter below also keeps the component's actual subscription open and
 * renders again on a changed snapshot. This checks registry-to-list wiring, not React's
 * browser scheduling; inspector-component-groups.test.tsx covers both PropertyInspector hosts.
 * Owner release is the host's (contract-plugins 11 / contract-ui-surfaces 6).
 * Fakes never release themselves; activation only re-registers their presentation rules,
 * like the real PLC plugin. Model clear is n/a: these rules are installation-scoped.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  contract, createSeamHost, runSeamMatrix, type SeamCells, type SeamProfile,
} from './helpers/seam-harness';
import {
  inspectorComponentGroups, inspectorComponentGroupMembers, inspectorComponentGroupsVersion,
  registerInspectorComponentGroup, registerInspectorComponentGroupMember, subscribeInspectorComponentGroups,
} from '../src/core/hmi/rv-inspector-component-group-registry';
import { InspectorComponentList } from '../src/core/hmi/InspectorComponentList';

type Subscribe = (listener: () => void) => () => void;
const { readStore } = vi.hoisted(() => ({ readStore: vi.fn() }));
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useSyncExternalStore: readStore,
}));
// Reveal state is independent of this registration contract; preserve the other exports
// for the real plugin host's dependency graph.
vi.mock('../src/core/hmi/inspector-field-touch', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/hmi/inspector-field-touch')>(),
  useInspectorFieldReveal: () => null,
}));

const offs: Array<() => void> = [];
const subscriptions: Array<() => void> = [];
const keep = (off: () => void): (() => void) => { offs.push(off); return off; };
let sequence = 0;
interface Component { type: string; data: Record<string, unknown> }
interface List {
  groupId: string;
  anchor: string;
  components: Component[];
  html: string;
  renders: number;
  version: number;
  rendersAtCall: number;
  versionAtCall: number;
  render(): void;
}

/** The same props as the authored and pathless runtime lists in PropertyInspector. */
function list(nodePath = 'Cell/Point'): List {
  const groupId = `seam-inspector-group-${++sequence}`;
  const anchor = `${groupId}-anchor`;
  const binding: { subscribe?: Subscribe; getSnapshot?: () => number } = {};
  const ctx: List = {
    groupId, anchor, components: [anchor, 'b', 'a', 'other'].map(type => ({ type, data: {} })),
    html: '', renders: 0, version: -1, rendersAtCall: 0, versionAtCall: -1,
    render() {
      readStore.mockImplementation((subscribe: Subscribe, getSnapshot: () => number) => {
        binding.subscribe = subscribe; binding.getSnapshot = getSnapshot;
        return getSnapshot();
      });
      ctx.html = renderToStaticMarkup(createElement(InspectorComponentList, {
        components: ctx.components, nodePath,
        renderComponent: (component, embedded) => createElement('section', {
          'data-card': component.type, 'data-embedded': String(embedded),
        }, component.type),
      }));
      ctx.renders++;
    },
  };
  ctx.render();
  // Capture what the real component passed to useSyncExternalStore, not a separately
  // invented subscription. A missing/wrong hook binding must fail this contract.
  expect(binding.subscribe).toBe(subscribeInspectorComponentGroups);
  expect(binding.getSnapshot).toBe(inspectorComponentGroupsVersion);
  const store = { subscribe: binding.subscribe!, getSnapshot: binding.getSnapshot! };
  ctx.version = store.getSnapshot();
  subscriptions.push(store.subscribe(() => {
    const next = store.getSnapshot();
    if (next !== ctx.version) { ctx.version = next; ctx.render(); }
  }));
  return ctx;
}

const addAnchor = (ctx: List, owner = 'seam-core'): (() => void) => keep(registerInspectorComponentGroup({
  owner, id: ctx.groupId, anchor: ctx.anchor, label: ctx.groupId,
}));
const addMember = (ctx: List, key: string, order?: number, owner = 'seam-core'): (() => void) => keep(registerInspectorComponentGroupMember({
  owner, groupId: ctx.groupId, componentType: key, label: `facet-${key}`, order,
}));
function cards(ctx: Pick<List, 'html'>): Array<{ type: string; embedded: boolean }> {
  return [...ctx.html.matchAll(/<section data-card="([^"]+)" data-embedded="(true|false)">/g)]
    .map(match => ({ type: match[1], embedded: match[2] === 'true' }));
}
const groupedMembers = (ctx: List): string[] => cards(ctx)
  .filter(card => card.embedded && card.type !== ctx.anchor).map(card => card.type);
const ordinary = (ctx: List): string[] => cards(ctx).filter(card => !card.embedded).map(card => card.type);

const PROFILE: SeamProfile<List> = {
  seam: 'inspector-component-groups',
  setup() { const ctx = list(); addAnchor(ctx); return ctx; },
  register(ctx, plugin, key, order) {
    const register = () => { addMember(ctx, key, order, plugin.self.id); };
    register();
    // No onDeactivate/dispose cleanup: the real host must release this owner's entries.
    // As with PLC, activation re-registers; the registry must restore its original place.
    plugin.self.onActivate = register;
  },
  callPoint(ctx) {
    ctx.render();
    ctx.rendersAtCall = ctx.renders;
    ctx.versionAtCall = ctx.version;
  },
  held: groupedMembers,
  expectedOrder: regs => regs.map((reg, index) => ({ ...reg, index }))
    .sort((a, b) => a.order - b.order || a.index - b.index).map(reg => reg.key),
  late(ctx, key) {
    contract(ctx.version > ctx.versionAtCall, 'late member did not advance the registry revision');
    contract(ctx.renders > ctx.rendersAtCall, 'late member did not notify the open list again');
    contract(groupedMembers(ctx).includes(key), `late member '${key}' did not join the open anchor card`);
    contract(!ordinary(ctx).includes(key), `late member '${key}' still has an ordinary card`);
  },
};
const CELLS: SeamCells = {
  'two-fakes': 'check',
  'late-registration': 'check',
  'release-on-disable': 'check',
  'release-on-model-clear': { na: 'installation-scoped presentation rules, like declared slots (contract-ui-surfaces 6: deactivation and dispose), are not resources built for a model and survive model clear' },
  'release-on-dispose': 'check',
  order: 'check',
  'deferred-import': { na: 'both registration APIs are synchronous and import nothing' },
};

beforeEach(() => {
  readStore.mockImplementation((_subscribe: Subscribe, getSnapshot: () => unknown) => getSnapshot());
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  // Unsubscribe open lists before unregistering the entries they were observing.
  subscriptions.splice(0).reverse().forEach(off => off());
  offs.splice(0).reverse().forEach(off => off());
  vi.restoreAllMocks();
});

describe('seam inspector-component-groups (plan-2665 P3, plan-2673)', () => {
  let results: Awaited<ReturnType<typeof runSeamMatrix>>;
  it('runs the matrix on the real plugin host', async () => {
    results = await runSeamMatrix(PROFILE, CELLS);
  }, 60_000);
  for (const c of Object.keys(CELLS) as (keyof SeamCells)[]) {
    it(`${c}: ${JSON.stringify(CELLS[c])}`, () => {
      const result = results[c];
      expect(result.status, result.detail).toBe(CELLS[c] === 'check' ? 'ok' : 'na');
    });
  }

  it.each(['Cell/Point', ''])('groups registrations made before the first render (nodePath=%s)', nodePath => {
    // Reserve the identity without opening an inspector first.
    const groupId = `seam-inspector-group-${++sequence}`, anchor = `${groupId}-anchor`;
    keep(registerInspectorComponentGroup({ owner: 'seam-core', id: groupId, anchor, label: groupId }));
    keep(registerInspectorComponentGroupMember({ owner: 'seam-core', groupId, componentType: 'a', label: 'facet-a' }));
    const html = renderToStaticMarkup(createElement(InspectorComponentList, {
      nodePath, components: [anchor, 'a', 'other'].map(type => ({ type, data: {} })),
      renderComponent: (component, embedded) => createElement('section', {
        'data-card': component.type, 'data-embedded': String(embedded),
      }, component.type),
    }));
    expect(cards({ html })).toEqual([
      { type: anchor, embedded: true }, { type: 'a', embedded: true }, { type: 'other', embedded: false },
    ]);
    expect(html).toContain(`aria-label="${groupId}"`);
  });

  it.each(['Cell/Point', ''])('late anchor and late member update an already open list (nodePath=%s)', nodePath => {
    const ctx = list(nodePath);
    expect(ordinary(ctx)).toEqual([ctx.anchor, 'b', 'a', 'other']);
    const firstRender = ctx.renders, firstRevision = ctx.version;
    addMember(ctx, 'a');
    expect(ctx.version).toBeGreaterThan(firstRevision);
    expect(ctx.renders).toBeGreaterThan(firstRender);
    expect(ordinary(ctx)).toContain('a');
    const beforeAnchor = ctx.renders;
    addAnchor(ctx);
    expect(ctx.renders).toBeGreaterThan(beforeAnchor);
    expect(groupedMembers(ctx)).toEqual(['a']);
    expect(ctx.html).toContain(`aria-label="${ctx.groupId}"`);
    PROFILE.callPoint(ctx);
    addMember(ctx, 'b', -1);
    PROFILE.late(ctx, 'b');
    expect(cards(ctx)).toEqual([
      { type: ctx.anchor, embedded: true }, { type: 'b', embedded: true },
      { type: 'a', embedded: true }, { type: 'other', embedded: false },
    ]);
  });

  it('contract-ui-surfaces 3: defaults order to 100, keeps registration ties and puts the anchor first', () => {
    const ctx = list(); addAnchor(ctx);
    addMember(ctx, 'b', 100); addMember(ctx, 'a');
    expect(groupedMembers(ctx)).toEqual(['b', 'a']);
    expect(cards(ctx)[0]).toEqual({ type: ctx.anchor, embedded: true });
    expect(ordinary(ctx)).toEqual(['other']);
  });

  it('member and anchor disposers restore ordinary cards live and are idempotent', () => {
    const ctx = list(); const removeAnchor = addAnchor(ctx);
    const removeA = addMember(ctx, 'a'), removeB = addMember(ctx, 'b');
    expect(groupedMembers(ctx)).toEqual(['a', 'b']);
    let revision = ctx.version, renders = ctx.renders;
    removeA();
    expect(ctx.version).toBeGreaterThan(revision);
    expect(ctx.renders).toBeGreaterThan(renders);
    expect(groupedMembers(ctx)).toEqual(['b']);
    expect(ordinary(ctx)).toEqual(['a', 'other']);
    expect(ctx.html).not.toContain('facet-a');
    revision = ctx.version; renders = ctx.renders;
    removeA();
    expect(ctx.version).toBe(revision); expect(ctx.renders).toBe(renders);
    removeAnchor();
    expect(ctx.version).toBeGreaterThan(revision); expect(ctx.renders).toBeGreaterThan(renders);
    expect(ordinary(ctx)).toEqual([ctx.anchor, 'b', 'a', 'other']);
    expect(ctx.html).not.toContain('aria-label=');
    // Anchor disposal changes presentation; it must not delete the member registration.
    expect(inspectorComponentGroupMembers(ctx.groupId).map(member => member.componentType)).toEqual(['b']);
    revision = ctx.version; renders = ctx.renders;
    removeAnchor();
    expect(ctx.version).toBe(revision); expect(ctx.renders).toBe(renders);
    removeB();
  });

  it('a member stays an ordinary card when the registered anchor component is absent', () => {
    const ctx = list(); ctx.components = ctx.components.filter(component => component.type !== ctx.anchor);
    addAnchor(ctx); addMember(ctx, 'a');
    expect(groupedMembers(ctx)).toEqual([]);
    expect(ordinary(ctx)).toEqual(['b', 'a', 'other']);
    expect(ctx.html).not.toContain(`aria-label="${ctx.groupId}"`);
    expect(ctx.html).not.toContain('facet-a');
  });

  it.each(['disable', 'remove'] as const)('host %s releases only owner A, updates open lists and preserves owner B', async action => {
    for (const nodePath of ['Cell/Point', '']) {
      const host = createSeamHost();
      const ownerA = 'seam-group-owner-a', ownerB = 'seam-group-owner-b';
      try {
        const ctx = list(nodePath), groupB = `${ctx.groupId}-b`;
        let removeAnchor!: () => void, removeMember!: () => void;
        const registerA = () => {
          removeAnchor = addAnchor(ctx, ownerA);
          removeMember = addMember(ctx, 'a', 100, ownerA);
        };
        // Activation re-registers; neither fake has a cleanup hook or calls a disposer.
        host.install(ownerA, registerA, { onActivate: registerA });
        host.install(ownerB, () => {
          keep(registerInspectorComponentGroup({ owner: ownerB, id: groupB, anchor: 'other', label: groupB }));
          keep(registerInspectorComponentGroupMember({ owner: ownerB, groupId: groupB, componentType: 'b', label: 'facet-b' }));
        });
        await host.load();
        const staleOffs = [removeMember, removeAnchor];
        expect(ordinary(ctx)).toEqual([]);
        const revision = ctx.version, renders = ctx.renders;
        host[action](ownerA);
        // No manual render/callPoint: teardown must notify the already-open list itself.
        expect(ctx.version).toBeGreaterThan(revision);
        expect(ctx.renders).toBeGreaterThan(renders);
        expect(inspectorComponentGroups().some(group => group.id === ctx.groupId)).toBe(false);
        expect(inspectorComponentGroupMembers(ctx.groupId)).toEqual([]);
        expect(inspectorComponentGroups().some(group => group.id === groupB)).toBe(true);
        expect(inspectorComponentGroupMembers(groupB).map(member => member.componentType)).toEqual(['b']);
        expect(ordinary(ctx)).toEqual([ctx.anchor, 'a']);
        expect(cards(ctx).filter(card => card.embedded).map(card => card.type)).toEqual(['other', 'b']);
        expect(ctx.html).not.toContain(`aria-label="${ctx.groupId}"`);
        expect(ctx.html).not.toContain('facet-a');
        expect(ctx.html).toContain(`aria-label="${groupB}"`);
        expect(ctx.html).toContain('facet-b');

        if (action === 'disable') host.enable(ownerA);
        else host.install(ownerA, registerA, { onActivate: registerA });
        // contract-ui-surfaces 3 applies to the groups as well as the member matrix.
        expect(inspectorComponentGroups().filter(group => [ctx.groupId, groupB].includes(group.id))
          .map(group => group.id)).toEqual([ctx.groupId, groupB]);
        expect(ordinary(ctx)).toEqual([]);
        expect(ctx.html).toContain('facet-a');
        const restoredRevision = ctx.version, restoredRenders = ctx.renders;
        staleOffs.forEach(off => { off(); off(); });
        expect(ctx.version).toBe(restoredRevision);
        expect(ctx.renders).toBe(restoredRenders);
        expect(inspectorComponentGroupMembers(ctx.groupId).map(member => member.componentType)).toEqual(['a']);
      } finally {
        host.remove(ownerA); host.remove(ownerB); host.dispose();
      }
    }
  });

  it('model clear preserves installation-scoped presentation rules of both owners (ui-surfaces 6, like declared slots)', async () => {
    const host = createSeamHost();
    try {
      const ctx = list();
      host.install('seam-model-owner-a', () => { addAnchor(ctx, 'seam-model-owner-a'); addMember(ctx, 'a', 100, 'seam-model-owner-a'); });
      host.install('seam-model-owner-b', () => { addMember(ctx, 'b', 100, 'seam-model-owner-b'); });
      await host.load();
      const revision = ctx.version, renders = ctx.renders;
      host.clearModel();
      expect(ctx.version).toBe(revision); expect(ctx.renders).toBe(renders);
      expect(groupedMembers(ctx)).toEqual(['a', 'b']);
      expect(inspectorComponentGroups().some(group => group.id === ctx.groupId)).toBe(true);
    } finally {
      host.remove('seam-model-owner-a'); host.remove('seam-model-owner-b'); host.dispose();
    }
  });
});
