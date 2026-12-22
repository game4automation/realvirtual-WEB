// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// LOP #465 (2026-11-20): MUs spawned by DES were never pickable — no hover tooltip, no
// selection, no MU data in the Inspector. The DES runner owns its MUs (their visuals are
// runtime clones); the pick reconciler and the MU data readers only knew the continuous
// transport manager's list. Now:
//  - the runner factory gives the run `SimDesControl.forEachMuVisual`;
//  - the DES workspace runs the core MuReconciler over it (synthetic `__mu#n` paths +
//    aux raycast targets of the one pick pipeline, released when the MU leaves);
//  - `TransportFacade.forEachMU` visits the DES visuals (MU data Inspector / labels).

import { expect, it } from 'vitest';
import type { Object3D } from 'three';
import { sourceFixture } from './phase4-source-fixture';
import { attachMuVisualAccess, forEachDesMuVisual, type DesMuVisual } from '../../src/plugins/des/des-mu-visuals';
import { createDesRunner } from '../../src/plugins/des/register-des-runner';
import { DESWorkspacePlugin } from '../../src/plugins/des/des-workspace-plugin';
import { TransportFacadeImpl } from '../../src/core/facades/transport-facade';
import type { RVTransportManager } from '../../src/core/engine/rv-transport-manager';
import type { RVViewer } from '../../src/core/rv-viewer';
import type { ModeId } from '../../src/core/rv-mode-manager';

/** A real animated DES run: Source -> Storage (holds) — every MU has a visual clone. */
function runWithVisuals(seconds = 30) {
  const f = sourceFixture('animated', 0, true);
  f.connect('Source', 'Storage'); f.connect('Storage', 'Sink');
  f.start(); f.advance(seconds);
  return f;
}

const visualsOf = (runner: Parameters<typeof forEachDesMuVisual>[0]): DesMuVisual[] => {
  const out: DesMuVisual[] = [];
  forEachDesMuVisual(runner, (mu) => out.push(mu));
  return out;
};

/** The viewer surface the DES workspace + MuReconciler touch, around a real runner. */
function viewerAround(control: unknown) {
  const registered = new Map<string, Object3D>();
  const aux = new Map<Object3D, Object3D>();
  let selectedPaths: string[] = [];
  const viewer = {
    simulationKernel: { mode: 'des', desControl: () => control, hasDesRunner: () => true, setMode() {} },
    runtime: { invalidateModeRequest() {} },
    features: {},
    modes: { activeMode: 'des' },
    registry: {
      registerNode: (path: string, node: Object3D) => { registered.set(path, node); },
      unregisterNode: (path: string) => { registered.delete(path); },
      getPathForNode: () => null,
    },
    raycastManager: {
      addAuxRaycastTarget: (mesh: Object3D, owner: Object3D) => { aux.set(mesh, owner); },
      removeAuxRaycastTarget: (mesh: Object3D) => { aux.delete(mesh); },
    },
    selectionManager: {
      getSnapshot: () => ({ selectedPaths, primaryPath: selectedPaths[0] ?? null }),
      selectPaths: (p: string[]) => { selectedPaths = p; },
      refreshHighlight() {},
    },
  } as unknown as RVViewer;
  return { viewer, registered, aux, select: (p: string[]) => { selectedPaths = p; }, selected: () => selectedPaths };
}

it('forEachDesMuVisual visits exactly the visible MUs of the run', () => {
  const f = runWithVisuals();
  const held = f.part('Storage').heldMUs as unknown as { visual: DesMuVisual | null }[];
  expect(held).toHaveLength(5);
  const visuals = visualsOf(f.runner);
  expect(visuals).toHaveLength(5);
  expect(new Set(visuals)).toEqual(new Set(held.map((mu) => mu.visual)));
});

it('the runner factory exposes SimDesControl.forEachMuVisual', () => {
  const runner = createDesRunner([], {} as never) as unknown as { forEachMuVisual?: unknown };
  expect(typeof runner.forEachMuVisual).toBe('function');
});

it('DES workspace: every visible DES MU becomes a pick target, released with the workspace', () => {
  const f = runWithVisuals();
  const control = attachMuVisualAccess(f.runner);
  const h = viewerAround(control);
  const plugin = new DESWorkspacePlugin();
  plugin.onModeActivate('des' as ModeId, h.viewer);
  plugin.onRender();

  const visuals = visualsOf(f.runner);
  expect(visuals).toHaveLength(5);
  // Each MU node is registered under a synthetic path and its meshes are aux targets owned by it.
  const nodes = new Set(h.registered.values());
  for (const mu of visuals) {
    const node = (mu as { node: Object3D }).node;
    expect(nodes.has(node), `MU ${node.name} registered`).toBe(true);
    expect(node.userData._muSelectable).toBe(true);
    expect(node.userData._muRef).toBe(mu);
    let owned = 0;
    node.traverse((o) => { if ((o as { isMesh?: boolean }).isMesh && h.aux.get(o) === node) owned++; });
    expect(owned, `MU ${node.name} has pick meshes`).toBeGreaterThan(0);
  }
  expect([...h.registered.keys()].every((p) => /^__mu#\d+$/.test(p)), 'synthetic paths only').toBe(true);

  // A selected MU that leaves is dropped from the selection; leaving DES releases everything.
  const [path] = h.registered.keys();
  h.select([path]);
  plugin.onModeDeactivate(null, h.viewer);
  expect(h.registered.size).toBe(0);
  expect(h.aux.size).toBe(0);
  expect(h.selected()).toEqual([]);
  for (const mu of visuals) expect((mu as { node: Object3D }).node.userData._muSelectable).toBeUndefined();
});

it('TransportFacade.forEachMU visits the DES visuals (MU data in the Inspector / labels)', () => {
  const f = runWithVisuals();
  const control = attachMuVisualAccess(f.runner);
  const emptyManager = { mus: [], preplacedMUs: [], hasMU: () => false } as unknown as RVTransportManager;
  const seen: unknown[] = [];
  new TransportFacadeImpl(emptyManager, null, () => control).forEachMU((mu) => seen.push(mu));
  expect(new Set(seen)).toEqual(new Set(visualsOf(f.runner)));
  // Outside DES mode (no control) nothing extra is visited.
  const none: unknown[] = [];
  new TransportFacadeImpl(emptyManager, null, () => null).forEachMU((mu) => none.push(mu));
  expect(none).toEqual([]);
});

it('MU data: a DES visual resolves to the logical DES MU id (the key the MU data store uses)', async () => {
  const { muDataIdOf } = await import('../../src/core/engine/rv-mu-data-access');
  const f = runWithVisuals();
  const control = attachMuVisualAccess(f.runner);
  const held = f.part('Storage').heldMUs as unknown as { id: number; visual: DesMuVisual | null }[];
  const emptyManager = { mus: [], preplacedMUs: [], hasMU: () => false } as unknown as RVTransportManager;
  const byVisual = new Map<unknown, number>();
  new TransportFacadeImpl(emptyManager, null, () => control).forEachMU((mu) => byVisual.set(mu, muDataIdOf(mu)));
  expect(byVisual.size).toBe(held.length);
  for (const mu of held) {
    // The visual clone has its own engine id; the reader must see the logical one.
    expect(byVisual.get(mu.visual), `visual of DES MU ${mu.id}`).toBe(mu.id);
  }
});
