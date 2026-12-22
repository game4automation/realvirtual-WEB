// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * LOP #209 — a ComponentReference of the main model (layout) into content INSIDE
 * a placement, stored as a PATH, is dead (node-identity rules 1/4: a stored path is
 * read in its own file; the layout file does not contain the placed content). The
 * functional re-resolve is a separate plan; this test pins that Problems tells the
 * truth about it:
 *
 *  - the live state: `Drive_Gear.MasterDrive` stays null, the follower does not move;
 *  - a path that names an EXISTING placed node (the Slide carries a Drive, so the
 *    placement's bake keeps it) is `reference-unresolved` "Reference into placed asset
 *    … not bound", naming the node — never `reference-target-baked-away` (which
 *    claimed a plain part merged away) and never `reference-rescued` ("it works now");
 *  - a path that names no node in the document's scope stays "Reference not found";
 *  - the remedy the message names (an address `<placement>#<id>`) binds: master set,
 *    follower moves, no reference problem.
 *
 * Real viewer, real loader over `data:` urls (`nested-placement-fixture`). The
 * fixture's model root is the glTF scene `AuxScene`, so `Layout/…` is the
 * root-stripped and `AuxScene/Layout/…` the root-prefixed spelling.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import type { RVDriveGear } from '../src/core/engine/rv-drive-gear';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { withComponent, group } from './fixtures/bake-fixture';
import {
  bootRealLoaderViewer, findByName, innerDataUrl, referenceNode, tick, toArrayBuffer,
  CELL_REF_NODE_ID, SLIDE_NODE_ID, type Booted,
} from './helpers/nested-placement-fixture';

let booted: Booted | null = null;
afterEach(() => { booted?.h.dispose(); booted = null; resetProblemsForTests(); });

type MasterRef = { path: string } | { address: string };

async function layoutBytes(master: MasterRef): Promise<ArrayBuffer> {
  const root = new Group();
  root.name = 'Layout';
  root.add(referenceNode('Cell_1', CELL_REF_NODE_ID, await innerDataUrl(), true, [3, 0, 0], 'cat:cell'));
  const follower = withComponent(group('Follower'), 'Drive', { Direction: 'LinearX', TargetSpeed: 100 });
  follower.userData.realvirtual.Drive_Gear = {
    MasterDrive: { type: 'ComponentReference', ...master, componentType: 'realvirtual.Drive' },
    GearFactor: 1, Offset: 0,
  };
  root.add(follower);
  return objectToGlb(root);
}

async function load(master: MasterRef) {
  booted = await bootRealLoaderViewer();
  const v = booted.h.viewer;
  await v.loadModel('layout.glb', { data: toArrayBuffer(await layoutBytes(master)).slice(0) });
  await v.whenSceneReady();
  const reg = v.registry!;
  const root = v.currentModelRoot!;
  const follower = findByName(root, 'Follower')!;
  const slide = findByName(root, 'Slide')!;
  expect(slide, 'the placement materialised its Slide').not.toBeNull();
  const gear = reg.componentOn<RVDriveGear>(follower, 'Drive_Gear')!;
  const x0 = follower.position.x;
  tick(booted.h, 60);
  const problems = getProblems().filter((p) => p.code.startsWith('reference-') && p.nodePath === reg.getPathForNode(follower));
  return { gear, moved: Math.abs(follower.position.x - x0), slidePath: reg.getPathForNode(slide)!, problems };
}

describe('LOP #209 — a layout path into placed content: dead, and Problems says so', () => {
  it('plain HMI load registers the offered action without command bootstrap and binds on its UI dispatch', async () => {
    const bytes = toArrayBuffer(await layoutBytes({ path: 'Layout/Cell_1/Slide' })).slice(0);
    // Isolate singleton registration from other cases; no planner or MCP bootstrap.
    vi.resetModules();
    const fixture = await import('./helpers/nested-placement-fixture');
    const { commandRegistry } = await import('../src/core/hmi/rv-command-registry');
    const problems = await import('../src/core/hmi/problems-store');
    const { SceneStore } = await import('../src/core/hmi/scene/scene-store');
    const { getSceneStore, setSceneStore } = await import('../src/core/hmi/scene/scene-store-ref');
    const fresh = await fixture.bootRealLoaderViewer();
    const viewer = fresh.h.viewer;
    const previous = getSceneStore();
    const store = new SceneStore(viewer);
    setSceneStore(store);
    try {
      viewer.modes.register({ id: 'hmi', label: 'HMI' });
      await viewer.modes.setModeAsync('hmi');
      expect(viewer.modes.activeMode).toBe('hmi');
      expect(commandRegistry.get('reference.storeAsAddress')).toBeUndefined();
      await viewer.loadModel('layout.glb', { data: bytes });
      await viewer.whenSceneReady();
      const registry = viewer.registry!;
      const follower = fixture.findByName(viewer.currentModelRoot!, 'Follower')!;
      const path = registry.getPathForNode(follower)!;
      const gear = registry.componentOn<RVDriveGear>(follower, 'Drive_Gear')!;
      expect(gear.masterDrive).toBeNull();
      const row = problems.getProblems().find(p => p.nodePath === path && p.action?.commandId === 'reference.storeAsAddress')!;
      expect(row).toBeDefined();
      const action = row.action!;
      const result = await commandRegistry.execute(action.commandId, action.args, { origin: 'ui', viewer });
      expect(result).toMatchObject({ ok: true, value: { status: 'applied' } });
      expect(gear.masterDrive?.name).toBe('Slide');
      const before = follower.position.x;
      fixture.tick(fresh.h, 60);
      expect(Math.abs(follower.position.x - before)).toBeGreaterThan(0.1);
      expect(problems.getProblems().filter(p => p.nodePath === path && p.code.startsWith('reference-'))).toEqual([]);
    } finally {
      store.dispose(); setSceneStore(previous!); fresh.h.dispose(); problems.resetProblemsForTests();
    }
  });

  it.each(['Layout/Cell_1/Slide', 'AuxScene/Layout/Cell_1/Slide'])(
    'path %s to an existing placed drive: unbound, reported as not bound (not baked away, not rescued)', async (path) => {
      const { gear, moved, slidePath, problems } = await load({ path });
      expect(gear.masterDrive, 'the live field stays unbound').toBeNull();
      expect(moved, 'the follower does not move').toBe(0);
      expect(problems.map((p) => p.code)).toEqual(['reference-unresolved']);
      const [p] = problems;
      expect(p!.severity).toBe('error');
      expect(p!.title).toBe(`Reference into placed asset Cell_1 not bound: ${path}`);
      expect(p!.detail).toContain(`"${slidePath}"`);
      expect(p!.detail).toContain('the field stays empty and the component runs without it');
      expect(p!.detail).not.toMatch(/works now|plain part|baked|merges away/);
      expect(p!.action).toEqual({ label: 'Store as address', commandId: 'reference.storeAsAddress',
        args: { node: p!.nodePath, component: 'Drive_Gear', field: 'MasterDrive', trail: [] } });
      expect(p!.detail).toContain('Store as address');
    });

  it('path Cell_1/Slide (names no node in the document scope): unbound, "Reference not found"', async () => {
    const { gear, moved, problems } = await load({ path: 'Cell_1/Slide' });
    expect(gear.masterDrive).toBeNull();
    expect(moved).toBe(0);
    expect(problems.map((p) => [p.code, p.severity, p.title])).toEqual([['reference-unresolved', 'error', 'Reference not found: Cell_1/Slide']]);
    expect(problems[0]!.action).toBeUndefined();
  });

  it.each(['Layout/Layout/Cell_1/Slide', 'Foo/Layout/Cell_1/Slide'])(
    'path %s with a wrong scene-root prefix stays unbound and offers no action', async path => {
      const { gear, moved, problems } = await load({ path });
      expect(gear.masterDrive).toBeNull();
      expect(moved).toBe(0);
      expect(problems).toHaveLength(1);
      expect(problems[0]!.action).toBeUndefined();
    });

  it('the remedy: the same target stored as an address binds — master set, follower moves, no problem', async () => {
    const { gear, moved, problems } = await load({ address: `${CELL_REF_NODE_ID}#${SLIDE_NODE_ID}` });
    expect(gear.masterDrive?.name).toBe('Slide');
    expect(moved).toBeGreaterThan(0.1);
    expect(problems).toEqual([]);
  });
});
