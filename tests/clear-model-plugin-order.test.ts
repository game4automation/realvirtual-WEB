// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { createTestViewer } from './helpers/create-test-viewer';
import { shareGlbBytes } from './helpers/share-glb-fixture';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { group, withComponent } from './fixtures/bake-fixture';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { IKPathVisualizerPlugin } from '../src/plugins/ik-path-visualizer-plugin';

describe('clearModel plugin cleanup order', () => {
  // contract-plugins rule 4: selection listeners must finish before plugins
  // release model resources, so they cannot rebuild for the dropped model.
  it('ends selection before onModelCleared and emits no selection change afterwards', async () => {
    const handle = await createTestViewer('webgl', { desRunner: false });
    const { viewer } = handle;
    const order: string[] = [];
    const selectionsAtClear: number[] = [];
    const loaded = vi.fn();
    let offSelection: (() => void) | undefined;
    viewer.use({
      id: 'clear-order-probe',
      init() {
        offSelection = viewer.on('selection-changed', () => { order.push('selection-changed'); });
      },
      onModelLoaded: loaded,
      onModelCleared() {
        order.push('onModelCleared');
        selectionsAtClear.push(viewer.selectionManager.getSnapshot().nodes.length);
      },
      dispose() { offSelection?.(); },
    });
    try {
      await viewer.loadModel('clear-order.glb', {
        data: shareGlbBytes({ scenes: [{ nodes: [0] }], nodes: [{ name: 'Selected' }] }),
        selfContained: true,
      });
      expect(loaded).toHaveBeenCalledOnce();
      const node = viewer.currentModelRoot!.getObjectByName('Selected')!;
      expect(node).toBeDefined();
      viewer.selectionManager.selectNode(node);
      expect(viewer.selectionManager.getSnapshot().nodes).toEqual([node]);

      viewer.clearModel();

      const clearedAt = order.indexOf('onModelCleared');
      expect(clearedAt).toBeGreaterThanOrEqual(0);
      expect.soft(order.slice(clearedAt + 1)).not.toContain('selection-changed');
      expect.soft(selectionsAtClear).toEqual([0]);
      expect(order).toEqual(['selection-changed', 'selection-changed', 'onModelCleared']);
    } finally { handle.dispose(); }
  });

  it('leaves no IK path visuals after clearing a selected robot', async () => {
    const handle = await createTestViewer('webgl', { desRunner: false });
    const { viewer } = handle;
    const plugin = new IKPathVisualizerPlugin();
    viewer.use(plugin);
    try {
      const tree = addressedRobotTree();
      const path = tree.getObjectByName('ExistingPath')!;
      const target = withComponent(group('Target'), 'IKTarget', {});
      setNodeId(target, 'clear-order-target');
      path.add(target);
      Object.assign(path.userData.realvirtual.IKPath, {
        RobotIK: { type: 'ComponentReference', componentType: 'RobotIK', address: '#nid-addressed-robot' },
        Path: [{ type: 'ComponentReference', componentType: 'IKTarget', address: '#clear-order-target' }],
      });
      await viewer.loadModel('clear-order-robot.glb', {
        data: await exportAssetGlb(tree, tree.name), selfContained: true, preserveHierarchy: true,
      });
      await viewer.whenSceneReady();
      viewer.selectionManager.selectNode(viewer.currentModelRoot!.getObjectByName('Robot')!);
      const shown = (plugin as unknown as { shown: Map<unknown, unknown> }).shown;
      expect(shown.size).toBe(1);

      viewer.clearModel();
      await Promise.resolve(); // catch a rebuild scheduled as a microtask, too

      expect(shown.size).toBe(0);
    } finally { handle.dispose(); }
  });
});
