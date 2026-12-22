// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2282 R2-1 — the `PluginContext.overlay` capability (plugins rule 1: a
 * capability the context lacks is added to the context, not taken from the viewer).
 *
 *  - `scene` is ONE root per plugin, added to the viewer scene lazily and re-attached
 *    after a scene rebuild dropped it;
 *  - `pickNode` answers through the one picking pipeline
 *    (`raycastManager.raycastForRVNodeDetailed`, bake-picking 15) and nothing while a
 *    render strategy blocks screen picks (bake-picking 21);
 *  - `emphasize` resolves paths through the registry into a plugin-namespaced aux set,
 *    one per channel; `release()` clears them all and removes the root.
 */

import { describe, expect, it, vi } from 'vitest';
import { Object3D, PerspectiveCamera, Scene } from 'three';
import { OVERLAY_EMPHASIS_PREFIX, PluginContextImpl } from '../src/core/rv-plugin-context';

function mockViewer() {
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const nodes = new Map<string, Object3D>([['M/A', new Object3D()], ['M/B', new Object3D()]]);
  const aux = new Map<string, readonly Object3D[] | null>();
  const viewer = {
    scene,
    camera,
    renderer: { domElement: { tagName: 'CANVAS' } },
    pointerPickBlocked: false,
    registry: { getNode: (p: string) => nodes.get(p) ?? null },
    highlighter: { setAuxEmphasis: vi.fn((id: string, roots: readonly Object3D[] | null) => { aux.set(id, roots); }) },
    raycastManager: { raycastForRVNodeDetailed: vi.fn(() => ({ path: 'M/A/Mesh', hitPoint: [0, 0, 0], hitNormal: [0, 1, 0] })) },
    markRenderDirty: vi.fn(),
    modes: { activeMode: null, setMode: () => {} },
  };
  return { viewer, nodes, aux };
}

describe('plan-2282 R2-1 — PluginContext.overlay', () => {
  it('gives each plugin its own lazily attached overlay root', () => {
    const { viewer } = mockViewer();
    const base = new PluginContextImpl(viewer as never);
    const a = base.forPlugin('force-a').overlay;
    const b = base.forPlugin('force-b').overlay;
    expect(viewer.scene.children).toHaveLength(0); // nothing until first use
    const rootA = a.scene;
    expect(rootA.parent).toBe(viewer.scene);
    expect(rootA.name).toBe('__rvPluginOverlay:force-a');
    expect(b.scene).not.toBe(rootA);
    // A scene rebuild that dropped the root gets it back on the next access.
    rootA.removeFromParent();
    expect(a.scene.parent).toBe(viewer.scene);
    expect(a.camera()).toBe(viewer.camera);
    expect(a.domElement).toBe(viewer.renderer.domElement);
  });

  it('picks through the one pipeline and nothing while picks are blocked', () => {
    const { viewer } = mockViewer();
    const overlay = new PluginContextImpl(viewer as never).forPlugin('p').overlay;
    expect(overlay.pickNode({ clientX: 3, clientY: 4 })).toBe('M/A/Mesh');
    expect(viewer.raycastManager.raycastForRVNodeDetailed).toHaveBeenCalledWith({ clientX: 3, clientY: 4 });
    viewer.pointerPickBlocked = true;
    expect(overlay.pickBlocked).toBe(true);
    expect(overlay.pickNode({ clientX: 3, clientY: 4 })).toBeNull();
    expect(viewer.raycastManager.raycastForRVNodeDetailed).toHaveBeenCalledTimes(1);
  });

  it('emphasizes per channel in a plugin-namespaced aux set; release clears all and drops the root', () => {
    const { viewer, nodes, aux } = mockViewer();
    const overlay = new PluginContextImpl(viewer as never).forPlugin('p').overlay;
    overlay.emphasize(['M/A'], 'one');
    overlay.emphasize(['M/B', 'unknown'], 'two');
    expect(aux.get(`${OVERLAY_EMPHASIS_PREFIX}p:one`)).toEqual([nodes.get('M/A')]);
    expect(aux.get(`${OVERLAY_EMPHASIS_PREFIX}p:two`)).toEqual([nodes.get('M/B')]);
    overlay.emphasize(null, 'one');
    expect(aux.get(`${OVERLAY_EMPHASIS_PREFIX}p:one`)).toBeNull();
    const root = overlay.scene;
    overlay.release();
    expect(aux.get(`${OVERLAY_EMPHASIS_PREFIX}p:two`)).toBeNull();
    expect(root.parent).toBeNull();
  });

  // plan-2620 P3: the existing seam, extended generically - nodes the caller resolved from stored
  // addresses (node-identity 4) and a colour per channel (one colour per multiuser participant).
  it('emphasizes already resolved nodes in a channel colour; release clears coloured channels too', () => {
    const { viewer, nodes, aux } = mockViewer();
    const overlay = new PluginContextImpl(viewer as never).forPlugin('p').overlay;
    const resolved = new Object3D();
    overlay.emphasize([resolved, 'M/A'], 'presence:g1', { color: 0xe53935 });
    const id = `${OVERLAY_EMPHASIS_PREFIX}p:presence:g1`;
    expect(aux.get(id)).toEqual([resolved, nodes.get('M/A')]);
    expect(viewer.highlighter.setAuxEmphasis).toHaveBeenLastCalledWith(id, [resolved, nodes.get('M/A')], { color: 0xe53935 });
    // Without a colour the set has no own style (the mode's selection style), as before.
    overlay.emphasize(['M/B'], 'plain');
    const last = viewer.highlighter.setAuxEmphasis.mock.lastCall as unknown[];
    expect(last.slice(0, 2)).toEqual([`${OVERLAY_EMPHASIS_PREFIX}p:plain`, [nodes.get('M/B')]]);
    expect(last[2]).toBeUndefined();
    overlay.release();
    expect(aux.get(id)).toBeNull();
    expect(aux.get(`${OVERLAY_EMPHASIS_PREFIX}p:plain`)).toBeNull();
  });
});
