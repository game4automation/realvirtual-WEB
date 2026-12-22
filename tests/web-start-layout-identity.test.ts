// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { startLayoutOperatorFixture } from './helpers/start-layout-operator-fixture';
import { panelOpeners } from '../src/core/hmi/panel-registry';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
import { Scene } from 'three';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { loadGLB } from '../src/core/engine/rv-scene-loader';
import { WebOperatorPanelHost } from '../src/core/engine/rv-web-operator-panel-host';
import { SignalStore } from '../src/core/engine/rv-signal-store';

describe('start layout operator target identity', () => {
  it('keeps a stored address usable after rename, reparent and root rename', async () => {
    const { viewer, doc, loaded, owner, target, host, component } = await startLayoutOperatorFixture();
    const registry = new CommandRegistry(); ensureUiPanelCommandsRegistered(registry);
    try {
      const address = loaded.registry.getAddressForNode(target)!;
      const panels = [{ Kind: 'operator-panel', Target: { type: 'ComponentReference', componentType: 'WebOperatorPanel', address }, Open: true, X: 0, Y: 0, W: 0, H: 0, Collapsed: false }];
      await doc.setFieldAwaited('Cell/Layout', 'WebStartLayout', 'Panels', panels, []);
      const stored = structuredClone(owner.userData.realvirtual.WebStartLayout.Panels);
      expect(stored[0].Kind).toBe('operator-panel');
      expect(stored[0].Kind).not.toContain('/');
      expect(stored[0].Target).toEqual({ type: 'ComponentReference', componentType: 'WebOperatorPanel', address });
      expect(address).toMatch(/^#/);
      const check = async () => {
        host.rescan();
        expect(loaded.registry.resolveRefInOccurrence('', stored[0].Target)).toMatchObject({ status: 'resolved', node: target });
        expect(await registry.execute('ui.panel.open', { panelId: stored[0].Kind, target: address }, { viewer, origin: 'mcp' })).toMatchObject({ ok: true });
        expect(panelOpeners.get('operator-panel')?.currentTarget?.()).toBe(address);
        expect(owner.userData.realvirtual.WebStartLayout.Panels).toEqual(stored);
      };
      await doc.renameNodeAwaited('Cell/Target', 'RenamedControls'); await check();
      await doc.reparentNodes(['Cell/RenamedControls'], 'Cell/Layout'); await check();
      // Root names change on export under a document label; editor root renames are refused.
      const bytes = await exportAssetGlb(loaded.root, 'RenamedRoot');
      const reloaded = await loadGLB('renamed-layout.glb', new Scene(), { data: bytes, preserveHierarchy: true, loadKinematicsSidecar: false });
      expect(reloaded.root.name).toBe('RenamedRoot');
      const reopened = new WebOperatorPanelHost({ registry: reloaded.registry, signalStore: new SignalStore(), connectionMode: null });
      try {
        reopened.reset(); await reopened.ready();
        const opener = panelOpeners.get('operator-panel')!;
        expect(await opener.setOpen(true, address, { viewer } as never)).toBeUndefined();
        expect(opener.currentTarget?.()).toBe(address);
        expect(reopened.entries[0].component.node.name).toBe('RenamedControls');
      } finally { reopened.dispose(); }
    } finally { host.dispose(); component.dispose(); doc.dispose(); }
  });
});
