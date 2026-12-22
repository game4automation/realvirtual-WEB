// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import type { RVWebLink } from '../src/core/engine/rv-web-link';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { defineWebLinkFeature } from '../src/features/web-link.register';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

afterEach(() => { setActiveAssetContext(null); commandRegistry.attachViewer(undefined); });

// The add-component COMMAND belongs to the optional editor; WebLink itself is community.
describe.runIf(__RV_HAS_PRIVATE__)('WebLink command and undo round-trip', () => {
  it('adds on feature demand, sets Url through the registry and restores runtime state on undo/redo', async () => {
    const scene = new Scene();
    const root = new Group(); root.name = 'Asset'; scene.add(root);
    const node = new Object3D(); node.name = 'Display'; root.add(node);
    const registry = new NodeRegistry();
    root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
    const path = NodeRegistry.computeNodePath(node);
    const viewer = {
      scene, registry, signalStore: new SignalStore(), transportManager: new RVTransportManager(),
      currentModelRoot: root, modes: { activeMode: 'editor' },
      selectionManager: { getSnapshot: () => ({ selectedPaths: [] }), selectPaths() {}, clear() {} },
      markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on: () => () => {},
      rebuildGroupedBvh() {}, refitRaycastSubtrees() {}, getPlugin() { return undefined; },
    } as unknown as RVViewer;
    const features = new FeatureLoader(viewer);
    Object.assign(viewer, { features });
    defineWebLinkFeature(features, 'core');
    const doc = scratchAssetDocument(viewer);
    setActiveAssetContext({ viewer, doc });
    ensureEditorCommandsRegistered(); ensureComponentCommandsRegistered();
    try {
      const add = await commandRegistry.execute('editor.addComponent', { path, type: 'WebLink', propsJson: '{}' }, { viewer, origin: 'mcp' });
      expect(add).toMatchObject({ ok: true });
      expect(features.isActive('web-link')).toBe(true);
      expect(registry.getByPath<RVWebLink>('WebLink', path)?.Url).toBe('');
      const set = await commandRegistry.execute('component.setFields', {
        path, type: 'WebLink', props: JSON.stringify({ Url: 'https://example.org/manual', Label: 'Manual' }),
      }, { viewer, origin: 'mcp' });
      expect(set).toMatchObject({ ok: true, value: { applied: { Url: 'https://example.org/manual', Label: 'Manual' }, rejected: [] } });
      expect(registry.getByPath<RVWebLink>('WebLink', path)?.Url).toBe('https://example.org/manual');
      await doc.undo();
      expect(registry.getByPath<RVWebLink>('WebLink', path)?.Url).toBe('');
      await doc.undo();
      expect(node.userData.realvirtual?.WebLink).toBeUndefined();
      expect(registry.getByPath('WebLink', path)).toBeNull();
      await doc.redo(); await doc.redo();
      expect(registry.getByPath<RVWebLink>('WebLink', path)?.Url).toBe('https://example.org/manual');
    } finally { doc.dispose(); }
  });
});
