// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * LOP #900 (customer request): the scene tree keeps its open branches across a
 * scene REBUILD — a switch into or out of the Editor, a trip into a
 * LayoutObject's document and back — and a 3D selection inside a LayoutObject
 * still opens the tree down to the picked node.
 *
 * The panel loop is reproduced with the real helpers: flatten the rows, let the
 * memory reconcile them, open what it asks for, repeat until it asks for nothing
 * (the panel does the same from an effect on its visible rows).
 */

import { describe, expect, it } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import { flattenSceneRows, revealExpandKeysFor, type SceneRowContext, type SceneTreeNode } from '../src/core/hmi/hierarchy-rows';
import {
  HierarchyExpandMemory,
  expandRowViews,
  expandMemoryFor,
  recallTreeScroll,
  rememberTreeScroll,
  stableExpandKey,
} from '../src/core/hmi/hierarchy-expand-memory';
import { setNodeId } from '../src/core/engine/rv-node-id';

function group(name: string, ...children: Object3D[]): Group {
  const g = new Group();
  g.name = name;
  if (children.length) g.add(...children);
  return g;
}

/**
 * Scene ▸ Model ▸ { Cell ▸ Robot ▸ Arm ▸ Tool, Fences ▸ Fence }. Built fresh per
 * call: a rebuild gives the same nodes as NEW objects (new uuids).
 */
function buildScene() {
  const tool = group('Tool', group('TCP'));
  const arm = group('Arm', tool);
  const robot = group('Robot', arm);
  const cell = group('Cell', robot);
  const fences = group('Fences', group('Fence'));
  const model = group('Model', cell, fences);
  const scene = new Scene();
  scene.add(model);
  const ctx: SceneRowContext = { getPathForNode: () => null, overlay: null, modelRoot: model, hideRuntime: false, hideBaked: false };
  return { scene, model, cell, robot, arm, tool, fences, ctx };
}

/** One panel pass loop: reconcile until the memory asks for nothing. */
function settle(s: ReturnType<typeof buildScene>, expanded: Set<string>, memory: HierarchyExpandMemory, modelRoot: Object3D | null = s.model) {
  for (let pass = 0; pass < 20; pass++) {
    const rows = flattenSceneRows(s.scene, expanded, s.ctx);
    const toOpen = memory.reconcile(expandRowViews(rows, expanded, modelRoot));
    if (toOpen.length === 0) return rows;
    for (const k of toOpen) expanded.add(k);
  }
  throw new Error('reconcile did not settle');
}

function openNames(rows: ReturnType<typeof flattenSceneRows>, expanded: ReadonlySet<string>): string[] {
  return rows
    .filter((r) => expanded.has((r.node as SceneTreeNode).object.uuid) && r.node.hasChildren)
    .map((r) => r.node.name);
}


describe('expand state across a scene rebuild (LOP #900 point 1)', () => {
  it('a rebuilt tree (mode switch, document reload) re-opens the branches that were open', () => {
    const memory = new HierarchyExpandMemory();
    const a = buildScene();
    const expandedA = new Set([a.scene.uuid, a.model.uuid, a.cell.uuid, a.robot.uuid]);
    settle(a, expandedA, memory);

    // Rebuild: new objects, the uuid-keyed set knows none of them. The panel
    // default-opens only the scene and model roots.
    const b = buildScene();
    const expandedB = new Set([b.scene.uuid, b.model.uuid]);
    const rows = settle(b, expandedB, memory);
    expect(openNames(rows, expandedB)).toEqual(['Scene', 'Model', 'Cell', 'Robot']);
    expect(rows.map((r) => r.node.name)).toContain('Arm');
  });

  it('never undoes a collapse the user made, and keeps branches hidden under it', () => {
    const memory = new HierarchyExpandMemory();
    const a = buildScene();
    const expanded = new Set([a.scene.uuid, a.model.uuid, a.cell.uuid, a.robot.uuid]);
    settle(a, expanded, memory);
    expanded.delete(a.cell.uuid); // user collapses Cell
    settle(a, expanded, memory);
    expect(expanded.has(a.cell.uuid)).toBe(false);

    const b = buildScene();
    const expandedB = new Set([b.scene.uuid, b.model.uuid]);
    settle(b, expandedB, memory);
    expect(expandedB.has(b.cell.uuid)).toBe(false);
    // Opening Cell again brings back Robot, which stayed remembered underneath.
    expandedB.add(b.cell.uuid);
    settle(b, expandedB, memory);
    expect(expandedB.has(b.robot.uuid)).toBe(true);
  });

  it('rows on screen before the viewer names the new model root are not taken as seen', () => {
    const memory = new HierarchyExpandMemory();
    const a = buildScene();
    settle(a, new Set([a.scene.uuid, a.model.uuid, a.cell.uuid]), memory);
    const b = buildScene();
    const expandedB = new Set([b.scene.uuid, b.model.uuid]);
    settle(b, expandedB, memory, null); // reload in flight: no model root yet
    settle(b, expandedB, memory);       // the viewer names it
    expect(expandedB.has(b.cell.uuid)).toBe(true);
  });

  it('the key does not change when the Editor stamps NodeIds on the same nodes', () => {
    const a = buildScene();
    const before = stableExpandKey(a.arm, a.model);
    for (const n of [a.cell, a.robot, a.arm]) setNodeId(n, `id-${n.name}`);
    expect(stableExpandKey(a.arm, a.model)).toBe(before);
    expect(before).toBe('@model/Cell/Robot/Arm');
  });

  it('tells same-named siblings apart', () => {
    const twin1 = group('Station');
    const twin2 = group('Station');
    const model = group('Model', twin1, twin2);
    expect(stableExpandKey(twin1, model)).toBe('@model/Station');
    expect(stableExpandKey(twin2, model)).toBe('@model/Station[1]');
  });

  it('one memory per document for the page session: into a LayoutObject document and back restores the first, nothing persisted', () => {
    const storageBefore = localStorage.length;
    const memA = expandMemoryFor('prj:docA');
    const a = buildScene();
    settle(a, new Set([a.scene.uuid, a.model.uuid, a.fences.uuid]), memA);

    // The placement's own document, with nothing open.
    const memInner = expandMemoryFor('prj:docInner');
    const inner = buildScene();
    settle(inner, new Set([inner.scene.uuid, inner.model.uuid]), memInner);

    // Back: the outer document is loaded again (new objects).
    const back = buildScene();
    const expanded = new Set([back.scene.uuid, back.model.uuid]);
    settle(back, expanded, expandMemoryFor('prj:docA'));
    expect(expanded.has(back.fences.uuid)).toBe(true);
    expect(expanded.has(back.cell.uuid)).toBe(false);
    // Transient UI state (contract node-identity 1/4/13): nothing went to storage.
    expect(localStorage.length).toBe(storageBefore);
    expect(Object.keys(localStorage).some((k) => k.includes('expanded-stable'))).toBe(false);
  });

  it('remembers the scroll offset per document', () => {
    rememberTreeScroll('prj:docA', 240);
    rememberTreeScroll('prj:docB', 0);
    expect(recallTreeScroll('prj:docA')).toBe(240);
    expect(recallTreeScroll('prj:docB')).toBe(0);
  });
});

describe('a 3D selection inside a LayoutObject reveals its row (LOP #900 point 2)', () => {
  for (const locked of [false, true]) {
    it(`opens the tree down to a node inside a ${locked ? 'locked' : 'free'} placement`, () => {
      const target = group('Sensor', group('Ray'));
      const placed = group('RollConveyor-2m', group('Transport', target));
      const placement = group('RollConveyor_2m_4', placed);
      placement.userData.realvirtual = { LayoutObject: { Locked: locked } };
      const nested = group('AuxScene_1', placement);
      const model = group('Model', nested);
      const scene = new Scene();
      scene.add(model);
      const ctx: SceneRowContext = { getPathForNode: () => null, overlay: null, modelRoot: model, hideRuntime: false, hideBaked: false };

      // Nothing open below the roots, as after a fresh load.
      const expanded = new Set([scene.uuid, model.uuid]);
      expect(flattenSceneRows(scene, expanded, ctx).some((r) => (r.node as SceneTreeNode).object === target)).toBe(false);

      // The keys the hierarchy opens for a pick (path and object reveal walk the same chain).
      for (const k of revealExpandKeysFor(target, scene)) expanded.add(k);
      const rows = flattenSceneRows(scene, expanded, ctx);
      const index = rows.findIndex((r) => (r.node as SceneTreeNode).object === target);
      expect(index).toBeGreaterThan(0);
      expect(rows.slice(0, index).map((r) => r.node.name)).toEqual(
        ['Scene', 'Model', 'AuxScene_1', 'RollConveyor_2m_4', 'RollConveyor-2m', 'Transport'],
      );
    });
  }
});
