// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { createElement } from 'react';
import { render, cleanup, waitFor } from '@testing-library/react';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import '../src/core/hmi/rv-ik-path-field-renderer';
import { robotQuickDocumentRig } from './helpers/robot-quick-document-rig';
import { IKPathVisualizerPlugin } from '../src/plugins/ik-path-visualizer-plugin';
import { robotPathCommandDescriptors } from '../src/core/hmi/robot-path-command-descriptors';
import { ensureIkCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { SceneLoadGate, whenSceneReady } from '../src/core/engine/rv-scene-ready';
import { RVViewer } from '../src/core/rv-viewer';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';

const cleanups: (() => void)[] = [];
afterEach(() => { cleanup(); setActiveEditTarget(null); setActiveAssetContext(null); cleanups.splice(0).reverse().forEach(fn => fn()); vi.restoreAllMocks(); });

describe('IK path numbering after document commands', () => {
  for (const asset of [false, true]) for (const running of [false, true]) for (const operation of ['insert', 'remove', 'remove-node', 'up', 'down']) {
    it(`${asset ? "asset" : "scene"}: ${operation}, undo and redo (running=${running})`, async () => {
      const r = await robotQuickDocumentRig(); cleanups.push(() => r.dispose());
      ensureIkCommandsRegistered();
      r.viewer.rebuildIKPaths = RVViewer.prototype.rebuildIKPaths.bind(r.viewer);
      for (const descriptor of robotPathCommandDescriptors()) r.commands.register(descriptor);
      await r.commands.preload(['ik.target.insert']);
      const initEvents = vi.fn();
      const offInit = r.viewer.on('ik-paths-rebuilt', initEvents);
      // Supply the same event port as the production component loader.
      r.a.path.init({ scene: r.scene, root: r.scene, registry: r.registry,
        signalStore: r.signalStore, events: r.viewer, transportManager: r.viewer.transportManager } as ComponentContext);
      expect(initEvents).not.toHaveBeenCalled(); offInit();
      for (let i = 0; i < 2; i++) expect((await r.teach()).ok).toBe(true);
      const labels = new Map<object, { node: Object3D; text?: string }>();
      Object.assign(r.viewer, { gizmoManager: { create(node: Object3D, options: { text?: string }) {
        const handle = { root: new Object3D(), update() {}, dispose() { labels.delete(handle); } };
        labels.set(handle, { node, text: options.text }); return handle;
      } } });
      const visualizer = new IKPathVisualizerPlugin(); visualizer.init(r.viewer);
      cleanups.push(() => visualizer.dispose()); r.select(r.robotPath);
      Object.assign(r.viewer.selectionManager, { subscribe: (fn: () => void) => r.viewer.on('selection-changed', fn) });
      Object.assign(r.viewer, { markShadowsDirty() {}, rebuildGroupedBvh() {} });
      const assetDoc = asset ? scratchAssetDocument(r.viewer, 'Numbering') : null;
      if (assetDoc) {
        cleanups.push(() => assetDoc.dispose());
        setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: assetDoc,
          setField: assetDoc.setField.bind(assetDoc), unsetField: assetDoc.unsetField.bind(assetDoc),
          withTransaction: assetDoc.withTransaction.bind(assetDoc) });
        setActiveAssetContext({ viewer: r.viewer, doc: assetDoc });
      }
      const history = assetDoc ?? r.doc;
      const initial = r.a.path.targets.map(t => t.node);
      const notified = vi.fn(); const off = r.viewer.on('ik-paths-rebuilt', notified); cleanups.push(off);
      const check = async (expectedNodes: Object3D[]) => {
        await Promise.resolve();
        expect(r.a.path.targets.map(t => t.node)).toEqual(expectedNodes);
        const rawTargets = r.a.path.node.userData.realvirtual.IKPath.Path
          .map((ref: unknown) => r.registry.storedNode(r.a.path.node, ref as never)).filter((node: Object3D | null) => node && r.registry.componentOn(node, 'IKTarget'));
        expect(r.a.path.targets.map(t => t.node)).toEqual(rawTargets);
        visualizer.onRender();
        const targets = r.a.path.targets;
        expect([...labels.values()].filter(x => x.text).map(x => [x.node.uuid, x.text]))
          .toEqual(targets.map((t, i) => [t.node.uuid, String(i + 1)]));
        const line = r.scene.children.find(n => n.type === 'LineSegments') as import('three').LineSegments;
        const actual = Array.from(line.geometry.attributes.position.array);
        const expected: number[] = [];
        for (let i = 0; i < targets.length - 1; i++) for (const t of [targets[i], targets[i + 1]])
          expected.push(...t.node.matrixWorld.elements.slice(12, 15));
        expect(actual).toEqual(expected.map(Math.fround));
        const Renderer = fieldRendererRegistry.getRenderer('IKPath', 'Path')!;
        const panel = render(createElement(Renderer, { value: r.a.path.node.userData.realvirtual.IKPath.Path,
          fieldName: 'Path', componentType: 'IKPath', nodePath: r.registry.getPathForNode(r.a.path.node)!,
          viewer: r.viewer, signalStore: r.signalStore }));
        await waitFor(() => {
          let ordinal = 0;
          const expectedOrdinals = r.a.path.node.userData.realvirtual.IKPath.Path.map((ref: unknown) => {
            const node = r.registry.storedNode(r.a.path.node, ref as never);
            return node && r.registry.componentOn(node, 'IKTarget') ? String(++ordinal) : '\u2013';
          });
          const actualOrdinals = asset
            // P1 reference chips render the ordinal as the name button's first span.
            ? [...panel.container.querySelectorAll('[data-reference-state] > button > span[aria-hidden="true"]:first-child')].map(node => node.textContent!)
            : [...panel.container.querySelectorAll('.MuiTypography-root')].map(node => node.textContent!)
              // The first numeric Typography is the list's total count, not a row ordinal.
              .filter(text => /^(\d+|\u2013)$/.test(text)).slice(1);
          expect(actualOrdinals).toEqual(expectedOrdinals);
        }, { timeout: 10000 });
        panel.unmount();
      };
      await check(initial);
      if (running) { r.a.path.startPath(); expect(r.a.path.PathIsActive).toBe(true); }
      const pathPath = r.registry.getPathForNode(r.a.path.node)!;
      const targetPath = r.registry.getPathForNode(r.a.path.targets[1].node)!;
      const id = operation === 'insert' ? 'ik.target.insert' : operation.startsWith('remove') ? 'ik.target.remove' : 'ik.target.reorder';
      // Index-form removal only unlinks a reference. Target-form removal also
      // deletes this taught (op-created) node and exercises node restoration.
      const args = operation === 'insert' ? { pathPath, targetPath, where: 'before' }
        : operation === 'remove-node' ? { targetPath }
        : operation === 'remove' ? { pathPath, index: 1, keepNode: true }
        : { pathPath, fromIndex: operation === 'up' ? 1 : 0, toIndex: operation === 'up' ? 0 : 1 };
      // A library drop or variant change can materialize outside a model load.
      // Exercise the production readiness join without a placements event replay.
      const beginMaterializing = () => {
        let settle!: () => void;
        const materialized = new Promise<void>(resolve => { settle = resolve; });
        const placements = { state: 'materializing' as 'materializing' | 'idle', whenMaterialized: () => materialized };
        const sceneLoadGate = new SceneLoadGate();
        const ready = vi.fn(() => whenSceneReady({ placements, sceneLoadGate }));
        Object.assign(r.viewer, { placements, sceneLoadGate, whenSceneReady: ready });
        const before = [...labels.values()];
        r.select(r.robotPath);
        return async () => {
          await Promise.resolve();
          expect([...labels.values()]).toEqual(before);
          expect(ready).toHaveBeenCalledTimes(1);
          placements.state = 'idle'; settle();
          await whenSceneReady({ placements, sceneLoadGate });
          // The readiness continuation schedules one coalesced visual refresh.
          await Promise.resolve(); await Promise.resolve();
        };
      };
      const resume = beginMaterializing();
      r.select(r.robotPath);
      notified.mockClear();
      const result = await r.commands.execute(id, args, { viewer: r.viewer, origin: 'ui' });
      await resume();
      if (running && operation === 'insert') {
        expect(result).toMatchObject({ ok: false, kind: 'disabled' });
        expect(notified).not.toHaveBeenCalled(); await check(initial); return;
      }
      expect(result).toMatchObject({ ok: true });
      const expected = operation === 'insert'
        ? [initial[0], r.a.path.targets[1].node, ...initial.slice(1)]
        : operation.startsWith('remove') ? initial.filter((_, i) => i !== 1) : [initial[1], initial[0], ...initial.slice(2)];
      if (operation === 'up' || operation === 'down') expect(result).toMatchObject({ value: {
        order: expected.map((node, index) => ({ index, name: node.name, path: r.registry.getPathForNode(node) })),
      } });
      if (operation === 'insert') expect(initial).not.toContain(expected[1]);
      expect(notified).toHaveBeenCalledTimes(1); await check(expected);
      const insertedPath = operation === 'insert' ? r.registry.getPathForNode(expected[1])! : '';
      if (operation === 'remove-node') expect(r.registry.getNode(targetPath)).toBeNull();
      const resumeUndo = beginMaterializing();
      notified.mockClear(); await history.undo(); await resumeUndo();
      // Node restoration creates a new Object3D with the same registered identity.
      if (operation === 'remove-node') initial[1] = r.registry.getNode(targetPath)!;
      expect(notified).toHaveBeenCalledTimes(1); await check(initial);
      const resumeRedo = beginMaterializing();
      notified.mockClear(); await history.redo(); await resumeRedo();
      if (operation === 'insert') expected[1] = r.registry.getNode(insertedPath)!;
      if (operation === 'remove-node') expect(r.registry.getNode(targetPath)).toBeNull();
      expect(notified).toHaveBeenCalledTimes(1); await check(expected);
      const raw = r.a.path.node.userData.realvirtual.IKPath;
      raw.Path = [raw.Path[0], { type: 'ComponentReference', componentType: 'IKTarget', path: 'missing' }, ...raw.Path.slice(1)];
      r.a.path.rebuildTargets(r.registry);
      await check(expected);
      const Renderer = fieldRendererRegistry.getRenderer('IKPath', 'Path')!;
      const missingPanel = render(createElement(Renderer, { value: raw.Path, fieldName: 'Path',
        componentType: 'IKPath', nodePath: pathPath, viewer: r.viewer, signalStore: r.signalStore }));
      await waitFor(() => expect(missingPanel.container.textContent).toContain('\u2013'), { timeout: 10000 });
      missingPanel.unmount();
      notified.mockClear();
      r.a.path.rebuildTargets(r.registry); r.a.path.rebuildTargets(r.registry);
      expect(notified).not.toHaveBeenCalled(); off();
    });
  }
});
