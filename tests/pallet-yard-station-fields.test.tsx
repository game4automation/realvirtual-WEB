// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Suspense } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import type { DESRunner } from '../src/plugins/des/des-runner';
import { registerAllBehaviors } from '../src/core/behaviors';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { getActiveEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { createParamApplyService, type FieldOp, type ParamApplyViewer } from '../src/core/params/rv-param-apply';
import { paramValidatorOf, registerParamValidator } from '../src/core/params/rv-param-field';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { VariantStore } from '../src/core/variants/rv-variant-store';
import { createVariantEditTarget } from '../src/core/variants/rv-variant-edit-target';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { YARD_FIELDS } from '../src/plugins/models/PalletYard/yard-fields';
import { PalletYardPlugin } from '../src/plugins/models/PalletYard';
import { yardConfigOf, yardFieldChangeLogOf } from '../src/plugins/models/PalletYard/yard-runtime';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { clearShared } from './helpers/agv-harness';
import { devAssetAvailable } from './fixtures/dev-asset-available';

const URL = '/demo-realvirtual/PalletYard.glb';
const AVAILABLE = await devAssetAvailable(URL);
let h: TestViewerHandle;
let v: RVViewer;
let plugin: PalletYardPlugin;
let root: Object3D;
let doc: AssetDocument;
let overlay: RvExtrasEditorPlugin;
let resets = 0;
let offReset: (() => void) | undefined;
let restorePlugins: (() => void) | undefined;
const abort = new AbortController();
const previousTarget = getActiveEditTarget();
const extras = (): Record<string, unknown> => root.userData.realvirtual.PalletYard;
const cfg = () => yardConfigOf(plugin.runtime!);
const flushLive = () => {
  const rt = plugin.runtime!;
  const manager = (v.simulationKernel!.desControl() as unknown as DESRunner).getManager();
  manager.processUpTo(rt.clock.now(), 1e8); rt.frame();
};
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function settled() {
  await plugin.yardPlanning.fieldRebuild;
  const started = performance.now();
  while (v.inStructuralEdit || plugin.runtime === null) {
    if (performance.now() - started > 30_000) throw new Error('station edit did not settle');
    await sleep(20);
  }
}
const edit = async (field: string, value: number | boolean) => {
  await doc.withTransaction('Set station field', () => doc.setFieldAwaited(
    v.registry!.getPathForNode(root)!, 'PalletYard', field, value, extras()[field],
  ));
};
const op = (field: string, value: number | boolean): FieldOp => ({
  address: v.registry!.getAddressForNode(root)!, component: 'PalletYard', field, op: 'set', value,
});
const showInspector = async () => {
  const view = render(<Suspense fallback={<span role="status">Loading station fields…</span>}>
    <ComponentSection nodePath={v.registry!.getPathForNode(root)!}
      componentType="PalletYard" data={extras()} viewer={v} signalStore={v.signalStore}
      getFieldEditState={field => overlay.getFieldEditState(v.registry!.getPathForNode(root)!, 'PalletYard', field)}
      overriddenFields={new Set()} consumedOnly onFieldEdit={() => {}} onFieldReset={() => {}} onResetComponent={() => {}} />
  </Suspense>);
  // The first render loads the family renderer; later tests already have it cached.
  await within(view.container).findByRole('textbox', { name: 'StationRatePerHour.A1' }, { timeout: 30_000 });
  return view;
};

beforeAll(async () => {
  if (!AVAILABLE) return;
  clearShared();
  h = await createTestViewer('webgl'); v = h.viewer;
  v.loop.setPaused('station-fields', true);
  registerAllBehaviors(v.behaviors);
  // loadModel uses the production bake; no planning registry is installed.
  plugin = new PalletYardPlugin(); v.use(plugin);
  await v.loadModel(URL); await v.whenSceneReady(); await Promise.resolve();
  root = v.currentModelRoot!.getObjectByName('PalletYardRoot')!;
  v.scene.updateMatrixWorld(true);
  v.simulationKernel!.setMode('des'); await Promise.resolve();
  v.resetSimulation(); await settled();
  doc = scratchAssetDocument(v, 'StationFields');
  setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: doc, documentKey: doc.document,
    setField: (...args) => doc.setFieldAwaited(...args), unsetField: (...args) => doc.unsetField(...args),
    withTransaction: (label, fn) => doc.withTransaction(label, fn),
  });
  // The real overlay writer, without mounting unrelated inspector UI subscriptions.
  overlay = new RvExtrasEditorPlugin();
  (overlay as unknown as { _viewer: RVViewer })._viewer = v;
  const getPlugin = v.getPlugin.bind(v);
  const plugins = vi.spyOn(v, 'getPlugin').mockImplementation(((id: string) =>
    id === 'rv-extras-editor' ? overlay : getPlugin(id)) as typeof v.getPlugin);
  restorePlugins = () => plugins.mockRestore();
  offReset = v.on('simulation-reset', () => { resets++; });
}, 300_000);
afterEach(cleanup);
afterAll(async () => {
  setActiveEditTarget(previousTarget);
  abort.abort(); offReset?.(); restorePlugins?.(); doc?.dispose(); await sleep(300); h?.dispose(); clearShared();
});

describe.skipIf(!AVAILABLE)('station fields on the baked PalletYard', () => {
  it('shows all field-table rows and defaults on the untouched baked demo without authoring them', async () => {
    const runtime = plugin.runtime!;
    const manager = (v.simulationKernel!.desControl() as unknown as DESRunner).getManager();
    for (let time = 1; time <= 12; time++) {
      runtime.clock.schedule(time, () => {}); manager.processUpTo(time, 1e8); runtime.frame();
    }
    expect(runtime.clock.now()).toBeGreaterThan(0);
    const before = structuredClone(extras());
    for (const field of ['VehicleCount', 'SlotsPerModule', 'ShippingEverySec', 'ShippingDurationSec', 'BatteryThreshold', 'BatteryTarget']) {
      expect(before).not.toHaveProperty(field);
    }
    const { container } = await showInspector();
    for (const [field, def] of Object.entries(YARD_FIELDS)) {
      if (def.family) continue;
      const control = def.schema.type === 'boolean'
        ? screen.getByRole('checkbox', { name: field }) : screen.getByRole('textbox', { name: field });
      if (def.schema.type === 'number') expect((control as HTMLInputElement).value).toBe(String(before[field] ?? def.schema.default));
      if (def.schema.integer) {
        fireEvent.change(control, { target: { value: '2.5' } });
        fireEvent.keyDown(control, { key: 'Enter' });
        expect(extras()).toEqual(before);
      }
    }
    expect(container.textContent).toContain('Changing this value rebuilds the yard and resets the simulation.');
    expect(container.textContent).toContain('Changing this value resets the simulation.');
    for (const field of ['Size', 'VehicleCount', 'SlotsPerModule']) {
      const row = container.querySelector(`[data-component-field="${field}"]`)!;
      expect(row.parentElement!.textContent).toContain(YARD_FIELDS[field].effect === 'rebuild'
        ? 'rebuilds the yard and resets the simulation' : 'resets the simulation');
    }
    for (const field of ['ShippingEverySec', 'BatteryThreshold']) {
      const row = screen.getByRole('textbox', { name: field }).closest('[data-rv-button-id]')!;
      expect(row.textContent).not.toMatch(/resets|rebuilds/);
    }
    // The live family has no reset disclosure; Base is the current edit target.
    const rate = container.querySelector('[data-component-field="StationRatePerHour.A1"]')!;
    expect(rate.parentElement!.textContent).not.toContain('resets the simulation');
    expect(extras()).toEqual(before);
  });

  it('refuses the same candidates in Inspector, UI/MCP command dispatch and apply, with equal reasons and no partial write', async () => {
    ensureComponentCommandsRegistered();
    const path = v.registry!.getPathForNode(root)!;
    const service = createParamApplyService({ viewer: v as unknown as ParamApplyViewer,
      documentLoadId: () => 'station-fields', signal: () => abort.signal });
    const candidates: Array<[string, number | boolean, Record<string, number | boolean>]> = [
      ['BatteryThreshold', 80, {}], ['ShippingDurationSec', 1200, {}],
      ['VehicleCount', 9, {}], ['Size', 2.5, {}], ['SlotsPerModule', 1.5, {}],
      ['StationRatePerHour.A99', 70, {}], ['StationActive.A2', false, { 'StationActive.A1': false }],
      ['StationActive.V2', false, { 'StationActive.V1': false }],
    ];
    for (const [field, value, base] of candidates) {
      const prep = Object.entries(base).map(([name, val]) => op(name, val));
      if (prep.length) expect((await service.apply(prep, { origin: 'variant' })).ok).toBe(true);
      const before = structuredClone(extras());
      expect(overlay.updateOverlayField(path, 'PalletYard', field, value)).toBe(false);
      const reason = overlay.lastRefusal;
      expect(reason).toBeTruthy();
      for (const origin of ['ui', 'mcp'] as const) {
        const command = await commandRegistry.execute<{ rejected: { reason: string }[] }>('component.setFields', {
          path, type: 'PalletYard', props: JSON.stringify({ [field]: value, ShippingEverySec: 900 }),
        }, { viewer: v, origin });
        expect(command.ok).toBe(true);
        if (command.ok) expect(command.value.rejected[0].reason).toBe(reason);
      }
      const applied = await service.apply([op(field, value)], { origin: 'variant' });
      expect(applied).toMatchObject({ ok: false, error: 'invalid' });
      // Type/range admission still precedes the transaction's cross-field validator.
      if (service.checkValue('PalletYard', field, value).ok) expect(applied.detail).toBe(reason);
      expect(extras()).toEqual(before);
      if (prep.length) expect((await service.apply(prep.map(p => ({ ...p, op: 'unset' as const })), { origin: 'variant' })).ok).toBe(true);
    }
    // Valid candidates pass the same three entry points.
    expect(overlay.updateOverlayField(path, 'PalletYard', 'BatteryThreshold', 25)).toBe(true);
    await doc.document.whenIdle(); expect(extras().BatteryThreshold).toBe(25);
    const command = await commandRegistry.execute<{ applied: Record<string, unknown>; rejected: unknown[] }>('component.setFields',
      { path, type: 'PalletYard', props: '{"BatteryThreshold":26}' }, { viewer: v, origin: 'mcp' });
    expect(command).toMatchObject({ ok: true, value: { applied: { BatteryThreshold: 26 }, rejected: [] } });
    expect((await service.apply([op('BatteryThreshold', 27)], { origin: 'variant' })).ok).toBe(true);
    expect(extras().BatteryThreshold).toBe(27);
    expect((await service.apply([{ ...op('BatteryThreshold', 27), op: 'unset' }], { origin: 'variant' })).ok).toBe(true);
  }, 120_000);

  it('applies complete battery candidates in submitted order, including invalid legacy repair', async () => {
    ensureComponentCommandsRegistered();
    const path = v.registry!.getPathForNode(root)!;
    const before = doc.document.opCount;
    const resetCount = resets;
    const set = async (props: Record<string, number>) => {
      const original = paramValidatorOf('PalletYard')!;
      const validate = vi.fn(original);
      registerParamValidator('PalletYard', validate);
      try {
        const result = await commandRegistry.execute<{ applied: Record<string, unknown>; rejected: unknown[] }>('component.setFields',
          { path, type: 'PalletYard', props: JSON.stringify(props) }, { viewer: v, origin: 'mcp' });
        expect(result).toMatchObject({ ok: true, value: { applied: props, rejected: [] } });
        expect(validate).toHaveBeenCalledOnce();
        await plugin.yardPlanning.fieldRebuild; flushLive();
      } finally { registerParamValidator('PalletYard', original); }
    };
    const historyFields = (): string[] => {
      const last = doc.document.ops.at(-1)!;
      return (last.kind === 'composite' ? last.ops : [last]).map(o => 'fieldName' in o ? o.fieldName : '');
    };
    extras().BatteryThreshold = 95; extras().BatteryTarget = 5; // Invalid legacy document data.
    await set({ BatteryThreshold: 30, BatteryTarget: 80 });
    expect(cfg().battery).toMatchObject({ threshold: 30, target: 80 });
    expect(historyFields()).toEqual(['BatteryThreshold', 'BatteryTarget']);
    await set({ BatteryThreshold: 85, BatteryTarget: 90 });
    expect(cfg().battery).toMatchObject({ threshold: 85, target: 90 });
    expect(doc.document.opCount).toBe(before + 2);
    expect(historyFields()).toEqual(['BatteryThreshold', 'BatteryTarget']);
    await set({ BatteryTarget: 80, BatteryThreshold: 30 });
    expect(cfg().battery).toMatchObject({ threshold: 30, target: 80 });
    expect(doc.document.opCount).toBe(before + 3);
    expect(historyFields()).toEqual(['BatteryTarget', 'BatteryThreshold']);
    await set({ BatteryTarget: 90, BatteryThreshold: 85 });
    expect(historyFields()).toEqual(['BatteryTarget', 'BatteryThreshold']);
    await set({ BatteryThreshold: 30, BatteryTarget: 80 });
    expect(historyFields()).toEqual(['BatteryThreshold', 'BatteryTarget']);
    expect(cfg().battery).toMatchObject({ threshold: 30, target: 80 });
    expect(resets).toBe(resetCount);
  });

  it('a refused whole candidate names every blamed field, including an unsubmitted field', async () => {
    ensureComponentCommandsRegistered();
    const path = v.registry!.getPathForNode(root)!;
    const before = structuredClone(extras());
    const count = doc.document.opCount;
    const result = await commandRegistry.execute('component.setFields', { path, type: 'PalletYard',
      props: '{"ShippingEverySec":100,"BatteryThreshold":90}' }, { viewer: v, origin: 'mcp' });
    expect(result).toMatchObject({ ok: true, value: { applied: {}, rejected: expect.arrayContaining([
      { field: 'ShippingDurationSec', reason: expect.any(String) },
      { field: 'BatteryThreshold', reason: expect.any(String) },
    ]) } });
    expect(extras()).toEqual(before); expect(doc.document.opCount).toBe(count);
  });

  it('a type without a candidate check keeps partial application and submitted order', async () => {
    registerComponentSchema('UnvalidatedFields', { First: { type: 'number', default: 1 }, Second: { type: 'number', default: 2 } });
    root.userData.realvirtual.UnvalidatedFields = { First: 1, Second: 2 };
    const path = v.registry!.getPathForNode(root)!;
    const result = await commandRegistry.execute('component.setFields', { path, type: 'UnvalidatedFields',
      props: '{"Second":20,"Missing":1,"First":10}' }, { viewer: v, origin: 'mcp' });
    expect(result).toMatchObject({ ok: true, value: { applied: { Second: 20, First: 10 },
      rejected: [{ field: 'Missing', reason: expect.stringContaining('Unknown field') }] } });
    const last = doc.document.ops.at(-1)!;
    expect(last.kind).toBe('composite');
    if (last.kind === 'composite') expect(last.ops.map(o => 'fieldName' in o ? o.fieldName : '')).toEqual(['Second', 'First']);
    expect(root.userData.realvirtual.UnvalidatedFields).toEqual({ First: 10, Second: 20 });
  });

  it('VehicleCount commands confirm the document write without awaiting the rebuild', async () => {
    const path = v.registry!.getPathForNode(root)!;
    const before = doc.document.opCount;
    const previousCount = plugin.yard.counts.vehicles;
    const rebuild = plugin.yardPlanning.rebuildFromStoredCount.bind(plugin.yardPlanning);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const blocked = vi.spyOn(plugin.yardPlanning, 'rebuildFromStoredCount').mockImplementationOnce(async ctx => {
      await wait; await rebuild(ctx);
    });
    try {
      const command = commandRegistry.execute('component.setFields', { path, type: 'PalletYard', props: '{"VehicleCount":5}' }, { viewer: v, origin: 'mcp' });
      const result = await Promise.race([command, sleep(1000).then(() => ({ timedOut: true }))]);
      expect(result).toMatchObject({ ok: true, value: { path, type: 'PalletYard', applied: { VehicleCount: 5 }, rejected: [] } });
      expect(extras().VehicleCount).toBe(5);
      expect(doc.document.opCount).toBe(before + 1);
      expect(plugin.yard.counts.vehicles).toBe(previousCount);
    } finally { release(); await plugin.yardPlanning.fieldRebuild; blocked.mockRestore(); }
    await doc.undo(); await settled();
    expect(extras()).not.toHaveProperty('VehicleCount');
    expect(plugin.yard.counts.vehicles).toBe(previousCount);
  }, 120_000);

  it('a scene-capable MCP Size command rebuilds after its composite write and undo restores Base', async () => {
    ensureComponentCommandsRegistered();
    const path = v.registry!.getPathForNode(root)!;
    const result = await commandRegistry.execute<{ applied: Record<string, unknown>; rejected: unknown[] }>('component.setFields', {
      path, type: 'PalletYard', props: '{"StationRatePerHour.A3":70,"Size":4}',
    }, { viewer: v, origin: 'mcp' });
    expect(result).toMatchObject({ ok: true, value: { applied: { Size: 4, 'StationRatePerHour.A3': 70 }, rejected: [] } });
    await plugin.yardPlanning.fieldRebuild; await settled();
    expect(plugin.yard.size).toBe(4);
    expect(cfg().vehicles).toHaveLength(6);
    expect(cfg().production.intervalPerOutput?.[2]).toBeCloseTo(3600 / 70);
    expect(extras()).not.toHaveProperty('VehicleCount');
    await doc.undo(); await plugin.yardPlanning.fieldRebuild; await settled();
    expect(plugin.yard.size).toBe(2);
    expect(extras()).not.toHaveProperty('StationRatePerHour.A3');
    expect(cfg().vehicles).toHaveLength(3);
  }, 300_000);

  it('a refused reset preserves the authored value and badge and shows the field error', async () => {
    const service = createParamApplyService({ viewer: v as unknown as ParamApplyViewer,
      documentLoadId: () => 'station-fields', signal: () => abort.signal });
    expect((await service.apply([op('BatteryThreshold', 85), op('BatteryTarget', 90)], { origin: 'variant' })).ok).toBe(true);
    const path = v.registry!.getPathForNode(root)!;
    // Seed a real Inspector override badge before asking for its default (80).
    expect(overlay.updateOverlayField(path, 'PalletYard', 'BatteryTarget', 91)).toBe(true);
    await doc.document.whenIdle();
    const before = doc.document.opCount;
    const badge = structuredClone(overlay.getSnapshot().overlay);
    overlay.resetField(path, 'PalletYard', 'BatteryTarget');
    expect(extras().BatteryTarget).toBe(91);
    expect(doc.document.opCount).toBe(before);
    expect(overlay.getSnapshot().overlay).toEqual(badge);
    expect(overlay.getFieldEditState(path, 'PalletYard', 'BatteryTarget')).toMatchObject({
      kind: 'error', reason: expect.stringContaining('charging threshold must be below the target'),
    });
    expect((await service.apply([op('BatteryThreshold', 30), op('BatteryTarget', 80)], { origin: 'variant' })).ok).toBe(true);
  }, 120_000);

  it.each([
    { threshold: 60, target: 90, base: 50, accepted: false },
    { threshold: 85, target: 95, base: 90, accepted: true },
  ])('variant reset validates the inherited Base target $base (accepted: $accepted)', async ({ threshold, target, base, accepted }) => {
    const service = createParamApplyService({ viewer: v as unknown as ParamApplyViewer,
      documentLoadId: () => 'variant-reset', signal: () => abort.signal });
    expect((await service.apply([op('BatteryThreshold', 30), op('BatteryTarget', base)], { origin: 'variant' })).ok).toBe(true);
    const store = new VariantStore({ apply: ops => service.apply(ops, { origin: 'variant' }),
      readBase: service.readBase, check: service.checkValue });
    const created = store.create('Battery settings');
    if (!created.ok || !created.id) throw new Error('variant creation failed');
    const key = (field: string) => ({ address: v.registry!.getAddressForNode(root)!, component: 'PalletYard', field });
    expect((await store.set(created.id, key('BatteryThreshold'), threshold)).ok).toBe(true);
    expect((await store.set(created.id, key('BatteryTarget'), target)).ok).toBe(true);
    expect((await store.activate(created.id)).ok).toBe(true);
    const previous = getActiveEditTarget();
    const editTarget = createVariantEditTarget({ store, variantId: created.id, host: v, check: service.checkValue });
    const path = v.registry!.getPathForNode(root)!;
    const overrides = structuredClone(store.variant(created.id)!.overrides);
    try {
      setActiveEditTarget(editTarget);
      expect(editTarget.inheritedFieldValue!(path, 'PalletYard', 'BatteryTarget')).toBe(base);
      overlay.resetField(path, 'PalletYard', 'BatteryTarget');
      if (!accepted) {
        expect(extras().BatteryTarget).toBe(target);
        expect(store.variant(created.id)!.overrides).toEqual(overrides);
        expect(overlay.getFieldEditState(path, 'PalletYard', 'BatteryTarget')).toMatchObject({
          kind: 'error', reason: expect.stringContaining('charging threshold must be below the target') });
        const row = await showInspector();
        expect(row.container.textContent).toContain('charging threshold must be below the target');
      } else {
        await waitFor(() => expect(extras().BatteryTarget).toBe(base));
        expect(store.variant(created.id)!.overrides.some(o => o.field === 'BatteryTarget')).toBe(false);
        expect(overlay.getFieldEditState(path, 'PalletYard', 'BatteryTarget')).toBeUndefined();
      }
    } finally {
      setActiveEditTarget(previous); editTarget.dispose();
      expect((await store.activate(null)).ok).toBe(true);
      expect((await service.apply([op('BatteryThreshold', 30), op('BatteryTarget', 80)], { origin: 'variant' })).ok).toBe(true);
    }
  }, 120_000);

  it('hand rate edits, undo and redo change the running takt without resetting or rebuilding', async () => {
    const runtime = plugin.runtime!;
    const rebuilt = vi.spyOn(plugin.yardPlanning, 'rebuildYard');
    const manager = (v.simulationKernel!.desControl() as unknown as DESRunner).getManager();
    for (let time = 1; time <= 120; time++) {
      runtime.clock.schedule(time, () => {}); manager.processUpTo(time, 1e8); runtime.frame();
    }
    const time = runtime.clock.now();
    expect(time).toBeGreaterThan(0);
    const before = resets;
    try {
      const { container, unmount } = await showInspector();
      const input = within(container).getByRole('textbox', { name: 'StationRatePerHour.A1' });
      fireEvent.change(input, { target: { value: '60' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => { flushLive(); expect(cfg().production.intervalPerOutput?.[0]).toBe(60); });
      unmount();
      expect(cfg().production.intervalPerOutput?.[0]).toBe(60);
      await doc.undo(); flushLive(); expect(cfg().production.intervalPerOutput?.[0]).toBe(90);
      await doc.redo(); flushLive(); expect(cfg().production.intervalPerOutput?.[0]).toBe(60);
      const log = yardFieldChangeLogOf(runtime);
      expect(log.map(({ simTime, seq, from, to }) => ({ simTime, seq, from, to }))).toEqual([
        { simTime: time, seq: 0, from: 40, to: 60 },
        { simTime: time, seq: 1, from: 60, to: 40 },
        { simTime: time, seq: 2, from: 40, to: 60 },
      ]);
      expect(log.every(change => change.address === v.registry!.getAddressForNode(root)
        && change.component === 'PalletYard' && change.field === 'StationRatePerHour.A1')).toBe(true);
      expect(plugin.runtime).toBe(runtime);
      expect(runtime.clock.now()).toBe(time);
      expect(resets).toBe(before);
      expect(rebuilt).not.toHaveBeenCalled();
    } finally { rebuilt.mockRestore(); }
  }, 120_000);

  it('hand station activity edits, undo and redo reset exactly once each without rebuilding', async () => {
    const rebuilt = vi.spyOn(plugin.yardPlanning, 'rebuildYard');
    let before = resets;
    try {
      const { unmount } = await showInspector();
      fireEvent.click(await screen.findByRole('checkbox', { name: 'StationActive.V2' }));
      await waitFor(() => expect(extras()['StationActive.V2']).toBe(false));
      await settled(); unmount();
      expect(resets - before).toBe(1);
      expect(cfg().stations.some(s => s.id === 'V2')).toBe(false);
      expect(yardFieldChangeLogOf(plugin.runtime!)).toEqual([]);
      before = resets;
      await doc.undo(); await settled();
      expect(resets - before).toBe(1);
      expect(cfg().stations.some(s => s.id === 'V2')).toBe(true);
      before = resets;
      await doc.redo(); await settled();
      expect(resets - before).toBe(1);
      expect(cfg().stations.some(s => s.id === 'V2')).toBe(false);
      expect(rebuilt).not.toHaveBeenCalled();
    } finally { rebuilt.mockRestore(); }
  }, 120_000);

  it('one variant with a rate and active flag resets once and never rebuilds', async () => {
    const rebuilt = vi.spyOn(plugin.yardPlanning, 'rebuildYard');
    const service = createParamApplyService({ viewer: v as unknown as ParamApplyViewer,
      documentLoadId: () => 'station-fields', signal: () => abort.signal });
    const before = resets;
    try {
      const result = await service.apply([op('StationRatePerHour.A1', 80), op('StationActive.V2', true)], { origin: 'variant' });
      expect(result.ok, JSON.stringify(result)).toBe(true); await settled();
      expect(resets - before).toBe(1);
      expect(rebuilt).not.toHaveBeenCalled();
      expect(cfg().production.intervalPerOutput?.[0]).toBe(45);
      expect(cfg().stations.some(s => s.id === 'V2')).toBe(true);
    } finally { rebuilt.mockRestore(); }
  }, 120_000);

  it('the Inspector shows one standard rate or toggle row per existing station, with bounds and units', async () => {
    // Authored key order must not reorder family rows. Dormant keys stay hidden.
    await edit('StationRatePerHour.A2', 50);
    await edit('Size', 4); await settled();
    await edit('StationRatePerHour.A3', 75);
    await edit('Size', 2); await settled();
    for (const size of [2, 4, 2]) {
      if (extras().Size !== size) { await edit('Size', size); await settled(); }
      const original = { ...extras() };
      const { container, unmount } = await showInspector();
      await screen.findByText('Production load');
      await waitFor(() => expect(container.querySelectorAll('[data-component-field^="StationRatePerHour."]')).toHaveLength(size));
      const rateRows = [...container.querySelectorAll('[data-component-field^="StationRatePerHour."]')];
      expect(rateRows.map(row => row.getAttribute('data-component-field')))
        .toEqual(Array.from({ length: size }, (_, i) => `StationRatePerHour.A${i + 1}`));
      expect(container.querySelectorAll('[data-component-field^="StationActive."]')).toHaveLength(size * 2);
      for (let i = 1; i <= size; i++) {
        const input = screen.getByLabelText(`StationRatePerHour.A${i}`);
        expect(input.getAttribute('min')).toBe('0');
        expect(input.getAttribute('max')).toBe('120');
        expect(screen.getByRole('checkbox', { name: `StationActive.A${i}` })).toBeTruthy();
        expect(screen.getByRole('checkbox', { name: `StationActive.V${i}` })).toBeTruthy();
      }
      expect(container.textContent).toContain('Pal/h');
      expect(extras()).toEqual(original); // Display defaults never write into rv_extras.
      expect(extras()['StationRatePerHour.A3']).toBe(75);
      unmount();
    }
  }, 300_000);
});
