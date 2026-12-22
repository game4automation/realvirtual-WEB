// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, InstancedMesh, Mesh, MeshBasicMaterial } from 'three';

const hint = vi.hoisted(() => vi.fn());
vi.mock('../src/core/hmi/instruction-store', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/hmi/instruction-store')>(), showInstruction: hint,
}));

async function fixture() {
  const store = await import('../src/core/overlay-visibility-store');
  const policy = await import('../src/core/viewer/selection-outline-load-policy');
  const geometry = new BoxGeometry(), material = new MeshBasicMaterial();
  const small = new Group(); small.add(new Mesh(geometry, material));
  // Only one matrix is allocated. The policy reads the rendered instance count,
  // so a synthetic large plant needs neither a renderer nor gigabytes of geometry.
  const large = new Group(), instances = new InstancedMesh(geometry, material, 1);
  instances.count = Math.floor(policy.SELECTION_OUTLINE_AUTO_OFF_TRIANGLES / 12) + 1;
  large.add(instances);
  const dispose = () => { instances.dispose(); geometry.dispose(); material.dispose(); };
  return { ...policy, store, small, large, instances, dispose };
}

describe('selection outline at model load', () => {
  beforeEach(async () => {
    localStorage.clear();
    const store = await import('../src/core/overlay-visibility-store');
    store._reloadOverlayVisibilityForTests();
    hint.mockClear();
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('applies the policy through loadModel after materialization, including the baked render tree', async () => {
    const f = await fixture();
    const { createTestViewer } = await import('./helpers/create-test-viewer');
    const { objectToGlb } = await import('../src/core/import/rv-import-object');
    const handle = await createTestViewer('webgl', { desRunner: false });
    handle.viewer.loop.stop();
    try {
      const data = await objectToGlb(f.small);
      await handle.viewer.loadModel('small-outline.glb', { data: data.slice(0) });
      expect(f.countRenderedModelTriangles(handle.viewer.currentModelRoot!)).toBe(12);
      expect(f.store.isOverlayVisible('selection-outline')).toBe(true);
      const smallRoot = handle.viewer.currentModelRoot;
      // Add the synthetic large render mesh only as materialization completes.
      // The policy must wait for it, rather than counting the main GLB alone.
      const materialized = vi.fn(() => {
        const root = handle.viewer.currentModelRoot;
        if (root && root !== smallRoot && f.instances.parent !== root) root.add(f.instances);
      });
      const offMaterialized = handle.viewer.on('placements-materialized', materialized);
      const apply = vi.spyOn(f.SelectionOutlineLoadPolicy.prototype, 'apply');
      await handle.viewer.loadModel('large-outline.glb', { data: data.slice(0) });
      expect(materialized).toHaveBeenCalledOnce(); offMaterialized();
      // The visual decision runs in a task after load completion, outside the load gate.
      await vi.waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith(handle.viewer.currentModelRoot));
      apply.mockRestore();
      expect(f.store.isOverlayVisible('selection-outline')).toBe(false);
      expect(hint).toHaveBeenCalledOnce();
      f.instances.removeFromParent();
      await handle.viewer.loadModel('small-again-outline.glb', { data: data.slice(0) });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(f.store.isOverlayVisible('selection-outline')).toBe(true);
      expect(hint).toHaveBeenCalledOnce();
    } finally { f.instances.removeFromParent(); handle.dispose(); f.dispose(); }
  }, 60_000);

  it('returns from load with gated nested placements pending, then applies once after scene readiness', async () => {
    const f = await fixture();
    const { bootNestedViewer, documentBytes, INNER_URL, OUTER_URL } = await import('./helpers/nested-placement-fixture');
    const boot = await bootNestedViewer({ gate: INNER_URL });
    const viewer = boot.h.viewer;
    viewer.loop.stop();
    const apply = vi.spyOn(f.SelectionOutlineLoadPolicy.prototype, 'apply');
    const off = viewer.on('placements-materialized', info => {
      if (!info.aborted) viewer.currentModelRoot!.add(f.instances);
    });
    try {
      await viewer.loadModel('nested-outline.glb', { data: await documentBytes([
        { name: 'Machine', id: 'nid-outline-machine', url: OUTER_URL },
      ]) });
      expect(viewer.sceneLoadGate.loading).toBe(false);
      expect(viewer.placements.state).toBe('materializing');
      // Let the background policy start waiting while the decode remains held.
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(apply).not.toHaveBeenCalled();
      let ready = false;
      const joined = viewer.whenSceneReady().then(() => {
        ready = true;
        expect(apply).not.toHaveBeenCalled();
      });
      await Promise.resolve();
      expect(ready).toBe(false);
      boot.open();
      await joined;
      await vi.waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith(viewer.currentModelRoot));
      expect(f.store.isOverlayVisible('selection-outline')).toBe(false);
      expect(hint).toHaveBeenCalledOnce();
    } finally { off(); boot.open(); f.instances.removeFromParent(); boot.h.dispose(); f.dispose(); }
  }, 60_000);

  it.each(['clear', 'supersede'] as const)('ignores a pending policy after %s', async action => {
    const f = await fixture();
    const { bootNestedViewer, documentBytes, plainBytes, INNER_URL } = await import('./helpers/nested-placement-fixture');
    const boot = await bootNestedViewer({ gate: INNER_URL });
    const viewer = boot.h.viewer;
    viewer.loop.stop();
    const apply = vi.spyOn(f.SelectionOutlineLoadPolicy.prototype, 'apply');
    try {
      await viewer.loadModel('pending-outline.glb', { data: await documentBytes([
        { name: 'Cell', id: 'nid-outline-cell', url: INNER_URL },
      ]) });
      const oldRoot = viewer.currentModelRoot!;
      oldRoot.add(f.instances);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(apply).not.toHaveBeenCalled();
      if (action === 'clear') viewer.clearModel();
      else await viewer.loadModel('replacement-outline.glb', { data: await plainBytes() });
      boot.open();
      await viewer.whenSceneReady();
      await new Promise(resolve => setTimeout(resolve, 0));
      if (action === 'clear') expect(apply).not.toHaveBeenCalled();
      else expect(apply).toHaveBeenCalledExactlyOnceWith(viewer.currentModelRoot);
      expect(f.store.isOverlayVisible('selection-outline')).toBe(true);
      expect(hint).not.toHaveBeenCalled();
    } finally { boot.open(); f.instances.removeFromParent(); boot.h.dispose(); f.dispose(); }
  }, 60_000);

  it('keeps a small model on, turns a large model off once, and clears that default on the next small load', async () => {
    const f = await fixture();
    try {
      new f.SelectionOutlineLoadPolicy().apply(f.small);
      expect(f.store.isOverlayVisible('selection-outline')).toBe(true);
      expect(hint).not.toHaveBeenCalled();
      const load = new f.SelectionOutlineLoadPolicy();
      const traverse = vi.spyOn(f.large, 'traverseVisible');
      load.apply(f.large); load.apply(f.large);
      expect(traverse).toHaveBeenCalledOnce();
      expect(f.store.isOverlayVisible('selection-outline')).toBe(false);
      expect(hint).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        text: 'Selection outline off for large model — enable in Display ▸ Overlays', style: 'toast',
      }));
      new f.SelectionOutlineLoadPolicy().apply(f.small);
      expect(f.store.isOverlayVisible('selection-outline')).toBe(true);
      expect(hint).toHaveBeenCalledOnce();
      new f.SelectionOutlineLoadPolicy().apply(f.large);
      expect(hint).toHaveBeenCalledTimes(2); // one hint for each large model load
    } finally { f.dispose(); }
  });

  it.each([true, false])('lets an explicit %s through view.overlay win across model loads without a hint', async visible => {
    const f = await fixture();
    try {
      const { CommandRegistry } = await import('../src/core/hmi/rv-command-registry');
      const { ensureOverlayCommandRegistered } = await import('../src/core/hmi/overlay-command');
      const commands = new CommandRegistry(); ensureOverlayCommandRegistered(commands);
      const result = await commands.execute('view.overlay', { category: 'selection-outline', visible },
        { origin: 'ui', viewer: { markRenderDirty: vi.fn() } as never });
      expect(result.ok).toBe(true);
      new f.SelectionOutlineLoadPolicy().apply(f.large);
      expect(f.store.isOverlayVisible('selection-outline')).toBe(visible);
      new f.SelectionOutlineLoadPolicy().apply(f.small);
      expect(f.store.isOverlayVisible('selection-outline')).toBe(visible);
      expect(hint).not.toHaveBeenCalled();
    } finally { f.dispose(); }
  });

  it('allows view.overlay to re-enable the outline after automatic OFF', async () => {
    const f = await fixture();
    const changed = vi.fn(), off = f.store.subscribeOverlayVisibility(changed);
    try {
      new f.SelectionOutlineLoadPolicy().apply(f.large);
      expect(f.store.isOverlayVisible('selection-outline')).toBe(false);
      expect(hint).toHaveBeenCalledOnce();
      changed.mockClear();
      const { CommandRegistry } = await import('../src/core/hmi/rv-command-registry');
      const { ensureOverlayCommandRegistered } = await import('../src/core/hmi/overlay-command');
      const commands = new CommandRegistry(); ensureOverlayCommandRegistered(commands);
      const result = await commands.execute('view.overlay', { category: 'selection-outline', visible: true },
        { origin: 'ui', viewer: { markRenderDirty: vi.fn() } as never });
      expect(result.ok).toBe(true);
      expect(changed).toHaveBeenCalledOnce();
      new f.SelectionOutlineLoadPolicy().apply(f.large);
      expect(f.store.isOverlayVisible('selection-outline')).toBe(true);
      expect(hint).toHaveBeenCalledOnce();
    } finally { off(); f.dispose(); }
  });

  it('uses the strict threshold, skips invisible subtrees, and handles non-indexed geometry', async () => {
    const f = await fixture();
    try {
      const exact = new Mesh(f.instances.geometry, f.instances.material);
      // Synthetic index count; all buffers remain the size of a single box.
      const index = exact.geometry.index!;
      const count = index.count;
      Object.defineProperty(index, 'count', { configurable: true, value: f.SELECTION_OUTLINE_AUTO_OFF_TRIANGLES * 3 });
      new f.SelectionOutlineLoadPolicy().apply(exact);
      expect(f.store.isOverlayVisible('selection-outline')).toBe(true);
      Object.defineProperty(index, 'count', { configurable: true, value: count });
      const hidden = new Group(); hidden.visible = false; hidden.add(f.instances);
      f.small.add(hidden);
      expect(f.countRenderedModelTriangles(f.small)).toBe(12);
      const nonIndexed = new Mesh(f.instances.geometry.toNonIndexed(), f.instances.material);
      f.small.add(nonIndexed);
      expect(f.countRenderedModelTriangles(f.small)).toBe(24);
      nonIndexed.geometry.dispose();
      expect(hint).not.toHaveBeenCalled();
    } finally { f.dispose(); }
  });
});
