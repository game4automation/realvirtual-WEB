// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it } from 'vitest';
import { startLayoutFixture } from './helpers/start-layout-fixture';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureWebStartLayoutCommandsRegistered } from '../src/core/hmi/web-start-layout-commands';
import { getInstructions, clearBySource } from '../src/core/hmi/instruction-store';
import { registerPanelOpener } from '../src/core/hmi/panel-registry';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import type { RVViewer } from '../src/core/rv-viewer';
import { useDesktopViewport } from './helpers/compact-viewport';
useDesktopViewport();

afterEach(() => { setActiveAssetContext(null); setActiveEditTarget(null); clearBySource('start-layout'); });

it('captures live mode and NodeId panel targets in ONE awaited viewer-target transaction and shows a toast', async () => {
  const { viewer, doc, owner, target, loaded } = await startLayoutFixture();
  const overlay = new RvExtrasEditorPlugin();
  (overlay as unknown as { _viewer: RVViewer })._viewer = viewer;
  Object.assign(viewer, {
    currentModelRoot: owner, documentOpenId: 1, features: { ensure: async () => {} },
    getPlugin: (id: string) => id === 'rv-extras-editor' ? overlay : undefined,
  });
  const log: string[] = [];
  let transactions = 0;
  setActiveEditTarget({
    available: true, persistsTo: 'scene',
    setField(path: string, type: string, field: string, value: unknown) { log.push(field); loaded.registry.getNode(path)!.userData.realvirtual[type][field] = value; },
    async setFieldAsync(path: string, type: string, field: string, value: unknown) { log.push(field); loaded.registry.getNode(path)!.userData.realvirtual[type][field] = value; },
    unsetField() {},
    async withTransaction(_label: string, fn: () => Promise<void>) { transactions++; await fn(); },
  } as unknown as EditTarget);
  ensureWebStartLayoutCommandsRegistered();
  target.userData.realvirtual = { ...target.userData.realvirtual, layer: 'x', Probe: {} };
  const off = registerPanelOpener('capture-test', { title: 'Capture test', targetComponentType: 'realvirtual.Probe', setOpen() {}, currentTarget: () => loaded.registry.getAddressForNode(target)! });
  // No declared type: the first component key of the target in the stored realvirtual.* form, never a layer key.
  const off2 = registerPanelOpener('capture-fallback', { title: 'Capture fallback', setOpen() {}, currentTarget: () => loaded.registry.getAddressForNode(target)! });
  try {
    const result = await commandRegistry.execute('layout.capture', { parts: ['mode', 'panels'] }, { viewer, origin: 'ui' });
    if (!result.ok) console.log('DBG', JSON.stringify(result));
    expect(result.ok).toBe(true);
    expect(transactions).toBe(1);
    expect(log.length).toBeGreaterThan(5);
    const captured = owner.userData.realvirtual.WebStartLayout;
    expect(captured.Mode).toBe('hmi');
    expect(captured.Panels.find((p: any) => p.Kind === 'capture-test').Target).toMatchObject({ type: 'ComponentReference', address: expect.stringContaining('#'), componentType: 'realvirtual.Probe' });
    expect(captured.Panels.find((p: any) => p.Kind === 'capture-fallback').Target.componentType).toBe('realvirtual.Probe');
    expect(JSON.stringify(captured.Panels)).not.toContain('"layer"');
    expect(getInstructions().some(i => i.text === 'Start layout captured. Save the document to keep it.')).toBe(true);
  } finally { off(); off2(); doc.dispose(); }
});

it('captures into the editor document as one undo step', async () => {
  const { viewer, doc, owner, target, loaded } = await startLayoutFixture();
  const off = registerPanelOpener('capture-test-2', { title: 'Capture test', targetComponentType: 'realvirtual.Probe', setOpen() {}, currentTarget: () => loaded.registry.getAddressForNode(target)! });
  Object.assign(viewer, { currentModelRoot: owner, documentOpenId: 1, features: { ensure: async () => {} } });
  Object.assign(viewer.modes, { activeMode: 'editor' });
  setActiveAssetContext({ viewer, doc });
  setActiveEditTarget({ available: true, persistsTo: 'asset' } as unknown as EditTarget);
  ensureWebStartLayoutCommandsRegistered();
  try {
    const before = structuredClone(owner.userData.realvirtual.WebStartLayout);
    const result = await commandRegistry.execute('layout.capture', { parts: ['panels'] }, { viewer, origin: 'ui' });
    if (!result.ok) console.log('DBG', JSON.stringify(result));
    expect(result.ok).toBe(true);
    const captured = structuredClone(owner.userData.realvirtual.WebStartLayout);
    await doc.undo(); expect(owner.userData.realvirtual.WebStartLayout).toEqual(before);
    await doc.redo(); expect(owner.userData.realvirtual.WebStartLayout).toEqual(captured);
  } finally { off(); doc.dispose(); }
});

it('reports an unsaveable workspace with a toast and leaves history untouched', async () => {
  const { viewer, doc, owner } = await startLayoutFixture();
  Object.assign(viewer, { currentModelRoot: owner, documentOpenId: 1, features: { ensure: async () => {} } });
  ensureWebStartLayoutCommandsRegistered();
  try {
    const result = await commandRegistry.execute('layout.capture', {}, { viewer, origin: 'ui' });
    expect(result.ok).toBe(false);
    expect(getInstructions().some(i => i.text?.includes('cannot be saved'))).toBe(true);
    expect(doc.ops).toHaveLength(0);
  } finally { doc.dispose(); }
});


it('captures and reapplies every operator instance with independent geometry and open state', async () => {
  const { startLayoutOperatorFixture } = await import('./helpers/start-layout-operator-fixture');
  const { RVWebOperatorPanel, WEB_OPERATOR_PANEL_TYPE } = await import('../src/core/engine/rv-web-operator-panel');
  const { publishPanelState, getPanelGeometryUpdate } = await import('../src/core/hmi/floating-panel-store');
  const { panelOpeners } = await import('../src/core/hmi/panel-registry');
  const { captureWebStartLayout } = await import('../src/core/engine/rv-web-start-layout-capture');
  const { applyWebStartLayout } = await import('../src/core/engine/rv-web-start-layout-apply');
  const { applyFixture } = await import('./helpers/start-layout-apply-fixture');
  const { CommandRegistry } = await import('../src/core/hmi/rv-command-registry');
  const { ensureUiPanelCommandsRegistered } = await import('../src/core/hmi/ui-panel-commands');
  const f = await startLayoutOperatorFixture();
  const second = new RVWebOperatorPanel(f.owner);
  second.Config = JSON.stringify({ version: 1, id: 'second-controls', title: 'Second', buttons: [] });
  f.loaded.registry.register(WEB_OPERATOR_PANEL_TYPE, 'Cell/Layout', second);
  second.init(); f.host.rescan();
  const opener = panelOpeners.get('operator-panel')!;
  const instances = opener.instances!();
  const ctx = { viewer: f.viewer, origin: 'ui' as const };
  try {
    expect(instances).toHaveLength(2);
    const rectangles = instances.map((instance, i) => ({ x: 100 + i * 100, y: 150 + i * 100, w: 500 + i * 100, h: 350 + i * 100 }));
    for (const [i, instance] of instances.entries()) {
      publishPanelState(instance.panelId, { open: true, rect: rectangles[i], collapsed: i === 1 });
      await opener.setOpen(i === 0, instance.target, ctx as never);
      if (i === 1) publishPanelState(instance.panelId, { open: false, rect: null, collapsed: true });
    }
    const captured = await captureWebStartLayout({ viewer: f.viewer, context: ctx as never, parts: ['panels'] });
    const panels = captured.Panels.filter(p => p.Kind === 'operator-panel');
    expect(panels).toHaveLength(2);
    panels.forEach((p, i) => expect(p).toMatchObject({ Target: { address: instances[i].target }, Open: i === 0, X: rectangles[i].x, Y: rectangles[i].y, W: rectangles[i].w, H: rectangles[i].h, Collapsed: i === 1 }));
    for (const instance of instances) await opener.setOpen(true, instance.target, ctx as never);
    const apply = applyFixture({ Mode: 'keep', Panels: panels });
    const registry = new CommandRegistry(); ensureUiPanelCommandsRegistered(registry);
    Object.assign(apply.context, {
      nodes: f.loaded.registry,
      resolveReference: (ref: { address: string }) => {
        const resolved = f.loaded.registry.resolveRefInOccurrence('', ref);
        return resolved.status === 'resolved' ? resolved.node : null;
      },
      executeLayoutCommand: (id: string, args: unknown) => id.startsWith('ui.panel')
        ? registry.execute(id, args, ctx) : Promise.resolve({ ok: true, value: {} }),
    });
    // plan-2578 P4 (changed on purpose, Thomas 2026-12-01: "ui.panel.close wird mit 'Operator
    // panels collapse instead of closing' abgelehnt"): the instance captured closed keeps its
    // window — the close is skipped silently with that reason; geometry and Collapsed still apply.
    expect((await applyWebStartLayout({ viewer: apply.applyContext, openId: 1 })).skipped)
      .toEqual([{ what: 'Panels[1] (operator-panel)', reason: 'Operator panels collapse instead of closing' }]);
    instances.forEach((instance, i) => {
      expect(getPanelGeometryUpdate(instance.panelId)?.rect).toEqual(Object.values(rectangles[i]));
      expect(f.host.entries.find(e => e.panelId === instance.panelId)?.open).toBe(true);
    });
  } finally { f.host.dispose(); second.dispose(); f.component.dispose(); f.doc.dispose(); }
});


it.each(['document', 'target', 'mode', 'openId', 'abort'] as const)('rolls back delayed viewer fields after a %s change', async change => {
  const { viewer, doc, owner } = await startLayoutFixture();
  const { componentSetFields } = await import('../src/core/hmi/component-commands');
  const { ERR_DOCUMENT_CHANGED } = await import('../src/core/editor/rv-editor-guard-core');
  Object.assign(owner.userData.realvirtual.WebStartLayout, { Mode: 'keep', SimState: 'keep' });
  const before = structuredClone(owner.userData.realvirtual.WebStartLayout);
  const overlay = new RvExtrasEditorPlugin();
  (overlay as unknown as { _viewer: RVViewer })._viewer = viewer;
  const controller = new AbortController();
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const writes: string[] = []; const newWrites: string[] = [];
  const target: EditTarget = {
    available: true, persistsTo: 'scene',
    setField() {}, unsetField() {},
    async setFieldAsync(_path, _type, field, value) {
      writes.push(field); owner.userData.realvirtual.WebStartLayout[field] = value;
      if (writes.length === 1) { started(); await gate; }
    },
    async withTransaction(_label, fn) { await fn(); },
  };
  setActiveEditTarget(target);
  Object.assign(viewer, { currentModelRoot: owner, documentOpenId: 1, getPlugin: () => overlay });
  try {
    const pending = componentSetFields.run({ viewer, origin: 'ui', signal: controller.signal } as import('../src/core/hmi/rv-command-registry').CommandContext,
      { path: 'Cell/Layout', type: 'WebStartLayout', props: JSON.stringify({ Mode: 'commissioning', SimState: 'pause' }) });
    await waiting;
    if (change === 'document') Object.assign(viewer, { currentModelRoot: owner.clone() });
    if (change === 'target') setActiveEditTarget({ ...target, async setFieldAsync(_p, _t, field) { newWrites.push(field); } });
    if (change === 'mode') Object.assign(viewer.modes, { activeMode: 'editor' });
    if (change === 'openId') Object.assign(viewer, { documentOpenId: 2 });
    if (change === 'abort') controller.abort();
    release();
    expect(await pending).toEqual({ ok: false, reason: ERR_DOCUMENT_CHANGED });
    expect(newWrites).toEqual([]);
    expect(writes).toEqual(['Mode', 'Mode']);
    expect(owner.userData.realvirtual.WebStartLayout).toEqual(before);
  } finally { release(); doc.dispose(); }
});
