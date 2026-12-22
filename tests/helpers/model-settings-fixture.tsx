// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { cleanup, render } from '@testing-library/react';
import { onTestFinished, vi } from 'vitest';
import { startLayoutFixture } from './start-layout-fixture';
import { modeManagerDouble } from '../fixtures/mode-manager-double';
import { RVViewerProvider } from '../../src/hooks/use-viewer';
import { RvExtrasEditorPlugin } from '../../src/core/hmi/rv-extras-editor';
import { PropertyInspector } from '../../src/core/hmi/rv-property-inspector';
import { loadFieldGroups } from '../../src/core/hmi/rv-component-section';
import { loadRuleAdapters } from '../../src/core/hmi/rv-inspector-adapters';
import { FeatureLoader } from '../../src/core/rv-feature-loader';
import { getActiveAssetContext, setActiveAssetContext } from '../../src/core/editor/active-asset-store';
import { getActiveEditTarget, setActiveEditTarget, type EditTarget } from '../../src/core/hmi/rv-edit-target';
import { loadSchemaFromSpec, registerComponentSchema } from '../../src/core/engine/rv-component-registry';
import type { WebOperatorPanelEntry } from '../../src/core/engine/rv-web-operator-panel';
import { RVConnectionMode } from '../../src/core/engine/rv-connection-mode';

/** Real inspector/plugin/provider, with an observable panel source and an explicit authoring target. */
export async function modelSettingsFixture(options: { controller?: boolean; addable?: boolean } = {}) {
  const f = await startLayoutFixture();
  const previousAsset = getActiveAssetContext(), previousTarget = getActiveEditTarget();
  const storage = new Map(Object.keys(localStorage).map(key => [key, localStorage.getItem(key)!]));
  localStorage.clear();
  let panelEntries: readonly WebOperatorPanelEntry[] = [];
  const panelListeners = new Set<() => void>();
  const unsubscribe = vi.fn();
  const panels = {
    getEntries: () => panelEntries,
    subscribe: (listener: () => void) => {
      panelListeners.add(listener);
      return () => { panelListeners.delete(listener); unsubscribe(); };
    },
  };
  const root = f.viewer.currentModelRoot!;
  const rootPath = f.viewer.registry!.getPathForNode(root)!;
  root.userData.realvirtual = { SceneSettings: {}, WebStartLayout: { SpeedFactor: 1 } };
  registerComponentSchema('ConnectionMode', loadSchemaFromSpec('ConnectionMode'));
  f.target.userData.realvirtual = options.controller ? { ConnectionMode: { StartMode: 'Simulation', Takeover: 'Model' } } : {};
  if (options.controller) {
    const instance = new RVConnectionMode(f.target);
    instance.init();
    f.viewer.registry!.register('ConnectionMode', f.viewer.registry!.getPathForNode(f.target)!, instance);
  }
  const editor = new RvExtrasEditorPlugin();
  Object.assign(editor, { _viewer: f.viewer });
  Object.assign(f.viewer, {
    documentOpenId: 1, webOperatorPanels: panels,
    getPlugin: (id: string) => id === 'rv-extras-editor' ? editor : undefined,
    bakeRegistry: { revision: 0 }, modes: modeManagerDouble({ activeMode: 'editor' }),
    features: new FeatureLoader(f.viewer), behaviors: { getActiveBinds: () => [] },
  });
  setActiveAssetContext({ viewer: f.viewer, doc: f.doc });
  const write = vi.fn();
  const target: EditTarget = { available: true, documentKey: f.doc, persistsTo: 'asset',
    setField: write, setFieldAsync: write, unsetField: vi.fn(), withTransaction: async (_label, fn) => fn(),
    ...(options.addable ? { addComponent: vi.fn(() => 'ConnectionMode') } : {}),
  };
  setActiveEditTarget(target);
  await Promise.all([loadFieldGroups(), loadRuleAdapters(),
    import('../../src/core/hmi/model-settings/ModelSettingsGroup'),
    import('../../src/core/hmi/rv-scene-settings-field-renderer-lazy'),
    import('../../src/core/hmi/rv-struct-list-field-descriptors')]);
  const mount = (path = rootPath) => {
    editor.selectNode(path, true);
    return render(<RVViewerProvider value={f.viewer}><PropertyInspector viewer={f.viewer} /></RVViewerProvider>);
  };
  onTestFinished(() => {
    cleanup(); editor.dispose(); f.doc.dispose(); setActiveAssetContext(previousAsset); setActiveEditTarget(previousTarget);
    localStorage.clear(); for (const [key, value] of storage) localStorage.setItem(key, value);
  });
  return { ...f, root, rootPath, editor, editTarget: target, write, mount, unsubscribe, panelListeners,
    setPanels(entries: readonly WebOperatorPanelEntry[]) {
      panelEntries = entries; for (const listener of panelListeners) listener();
    } };
}
