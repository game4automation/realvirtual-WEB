// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @rv-requires-private — the real Inspector host loads private rule modules.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { Object3D } from 'three';
import { InspectorExtensionSections, registerInspectorSection } from '../src/core/hmi/rv-inspector-section-registry';
import { registerLazyInspectorSection } from '../src/core/hmi/rv-inspector-section-store';
import { PropertyInspector } from '../src/core/hmi/rv-property-inspector';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalUsageService, installCoreSignalUsageProviders } from '../src/core/engine/rv-signal-usage-index';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { startLayoutFixture } from './helpers/start-layout-fixture';
import { forceCompactViewport } from './helpers/compact-viewport';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { warmInspectorRuleModules } from './helpers/inspector-rule-setup';
import type { RVViewer } from '../src/core/rv-viewer';

vi.mock('../src/hooks/use-hover', () => ({ useHoveredObject: () => null }));
await warmInspectorRuleModules();
const releases: Array<() => void> = [];
afterEach(() => {
  cleanup(); releases.splice(0).reverse().forEach(off => off());
  setActiveAssetContext(null); setActiveEditTarget(null);
  localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe('Inspector extension policy', () => {
  it('locked inspector shows no extension sections', async () => {
    const node = new Object3D();
    const viewer = {} as RVViewer;
    releases.push(registerInspectorSection(viewer, () => <span>Extension</span>, { runtimeCopy: true }));
    const load = vi.fn(async () => ({ default: () => <span>Lazy extension</span> }));
    releases.push(registerLazyInspectorSection(viewer, load, { runtimeCopy: true }));
    const ui = render(<InspectorExtensionSections viewer={viewer} node={node} readOnly runtimeCopy />);
    expect(ui.container.textContent).toBe('');
    expect(load).not.toHaveBeenCalled();
    ui.rerender(<InspectorExtensionSections viewer={viewer} node={node} runtimeCopy />);
    expect(screen.getByText('Extension')).toBeTruthy();
    expect(await screen.findByText('Lazy extension')).toBeTruthy();
  });

  it('hides extensions in the locked PropertyInspector and restores them on unlock', async () => {
    releases.push(forceCompactViewport(false));
    const host = await startLayoutFixture(); releases.push(() => host.doc.dispose());
    const signalStore = new SignalStore(), signalUsage = new SignalUsageService();
    const modes = modeManagerDouble({ activeMode: 'hmi' });
    Object.assign(host.viewer, { signalStore, signalUsage, modes,
      features: new FeatureLoader(host.viewer), bakeRegistry: { revision: 0 } });
    installCoreSignalUsageProviders(signalUsage, host.viewer);
    releases.push(() => signalUsage.dispose());
    const signal = new Object3D(); signal.name = 'Run';
    signal.userData.realvirtual = { PLCOutputBool: { Name: 'Run' } }; host.target.add(signal);
    const path = `${host.viewer.registry!.getPathForNode(host.target)}/Run`;
    host.viewer.registry!.registerNode(path, signal); signalStore.register('Run', path, false, 'PLCOutputBool');
    const editor = new RvExtrasEditorPlugin(); Object.assign(editor, { _viewer: host.viewer });
    Object.assign(host.viewer, { getPlugin: (id: string) => id === 'rv-extras-editor' ? editor : undefined });
    releases.push(registerInspectorSection(host.viewer, () => <button>Other extension write</button>));
    releases.push(setViewLockPolicy({ readOnlyInspector: true }));
    setActiveAssetContext({ viewer: host.viewer, doc: host.doc });
    localStorage.setItem('rv-inspector-consumed-only', 'false'); localStorage.setItem('rv-inspector-detached', 'false');
    editor.selectObject(host.target, true);
    const hostUI = () => <RVViewerProvider value={host.viewer}><PropertyInspector viewer={host.viewer} /></RVViewerProvider>;
    const ui = render(hostUI());
    await waitFor(() => expect(ui.container.textContent).not.toBe(''));
    expect(screen.queryByText('Signals')).toBeNull();
    expect(screen.queryByText('Other extension write')).toBeNull();
    act(() => { releases.push(setViewLockPolicy({ readOnlyInspector: false })); });
    expect(await screen.findByText('Other extension write')).toBeTruthy();
  });
});
