// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { plannerGridFixture } from './helpers/planner-grid-fixture';
import { physicsBlock, reloadPhysics } from './helpers/scene-physics-fixture';
import { getSceneSettings } from '../src/core/engine/rv-asset-reference';
import { inverseOp, materialise, sceneSettingsBeforeOps, type SetSceneSettingOp } from '../src/core/hmi/scene/rv-scene-edits';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { MacroRecorder, macroBookOf, type RvMacroCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { loadAssetGlbExporter } from '../src/core/editor/rv-asset-glb-export-loader';

afterEach(() => vi.restoreAllMocks());

describe('planner.setGridSize (plan-2523 §9.3)', () => {
  it.each([undefined, 750])('one step, dirty, immediate grid/snap, undo/redo and save/reload (%s)', async initial => {
    const f = await plannerGridFixture(initial);
    expect(f.registry.get('planner.setGridSize')).toMatchObject({ macro: true, toolClass: 'edit', readOnly: false });
    expect(await f.executeGrid(250)).toMatchObject({ ok: true, value: { previousValue: initial ?? null, changed: true } });
    expect(f.store.document.opCount).toBe(1);
    expect(f.store.document.dirty).toBe(true);
    expect(materialise(f.store.document.ops).sceneSettings).toEqual({ gridSizeMm: 250 });
    expect(f.layout.getSnapshot().gridSizeMm).toBe(250);
    expect(f.setTranslationSnap).toHaveBeenLastCalledWith(0.25);
    expect(getSceneSettings((await reloadPhysics(await f.bake())).root)?.gridSizeMm).toBe(250);
    await f.store.document.undo();
    expect(f.store.document.core.canUndo).toBe(false);
    expect(f.gridValue()).toBe(initial);
    // An absent model field has no opinion about the current local snap preference.
    expect(f.layout.gridSizeMm).toBe(initial ?? 250);
    const undone = await f.bake();
    expect(physicsBlock(undone)?.gridSizeMm).toBe(initial);
    expect(getSceneSettings((await reloadPhysics(undone)).root)?.gridSizeMm).toBe(initial);
    await f.store.document.redo();
    expect(f.store.document.opCount).toBe(1);
    expect(f.layout.gridSizeMm).toBe(250);
    expect(getSceneSettings((await reloadPhysics(await f.bake())).root)?.gridSizeMm).toBe(250);
    expect(await f.executeGrid(250)).toMatchObject({ ok: true, value: { changed: false } });
    expect(f.store.document.opCount).toBe(1);
  });

  it('records one macro line with the resolved millimetre value', async () => {
    const f = await plannerGridFixture();
    const book = macroBookOf(f.store.document), recorder = new MacroRecorder();
    recorder.start(f.store.document, book, 'grid', { name: 'Plant' });
    try {
      expect(await runCommandStep({ command: 'planner.setGridSize', args: { value: 125.5 },
        registry: f.registry, recorder, viewer: f.viewer })).toMatchObject({ recorded: true });
      const steps = book.macros.get('grid')!.steps;
      expect(steps).toHaveLength(1);
      expect(steps[0] as RvMacroCommandStep).toMatchObject({ command: 'planner.setGridSize', args: { value: 125.5 } });
    } finally { recorder.stop(); }
  });

  it.each(['ui', 'mcp'] as const)('refuses locked, restricted and outside planner for %s', async origin => {
    const f = await plannerGridFixture(750);
    const lock = await f.store.tryLockForReplace();
    expect(lock).not.toBeNull();
    try { expect(await f.executeGrid(250, origin)).toMatchObject({ ok: false, reason: 'The document is busy' }); }
    finally { f.store.unlockReplace(lock); }
    const release = setViewLockPolicy({ readOnlyInspector: true });
    try { expect(await f.executeGrid(250, origin)).toMatchObject({ ok: false, reason: expect.any(String) }); }
    finally { release(); }
    for (const mode of ['hmi', 'editor', 'des']) {
      f.modes.setActive(mode);
      expect(await f.executeGrid(250, origin)).toMatchObject({ ok: false, reason: 'Edit in the planner' });
    }
    expect(f.store.document.opCount).toBe(0);
    expect(f.gridValue()).toBe(750);
    expect(f.layout.gridSizeMm).toBe(750);
  });

  it('generic setFields refuses with the owning command name', async () => {
    const f = await plannerGridFixture(750);
    const editor = new RvExtrasEditorPlugin();
    vi.spyOn(f.viewer, 'getPlugin').mockImplementation(id => id === 'rv-extras-editor' ? editor as never
      : id === 'layout-planner' ? f.host as never : undefined);
    ensureComponentCommandsRegistered(f.registry);
    const path = f.viewer.registry!.getPathForNode(f.viewer.currentModelRoot!)!;
    expect(await f.registry.execute('component.setFields', { path, type: 'SceneSettings', props: JSON.stringify({ gridSizeMm: 250 }) },
      { origin: 'mcp', viewer: f.viewer })).toMatchObject({ ok: true, value: { applied: {}, rejected: [{ field: 'gridSizeMm',
        reason: 'Field "gridSizeMm" is set with the command planner.setGridSize' }] } });
    expect(f.store.document.opCount).toBe(0);
    expect(f.gridValue()).toBe(750);
  });

  it.each([[0], [-1], [Infinity], [NaN], [null], [undefined], ['250'], [{}]])('refuses invalid value %s', async value => {
    const f = await plannerGridFixture();
    expect(await f.registry.execute('planner.setGridSize', { value }, { origin: 'mcp', viewer: f.viewer }))
      .toMatchObject({ ok: false, reason: expect.any(String) });
    expect(f.store.document.opCount).toBe(0);
  });

  it.each([undefined, 750])('editor handback, undo/save/reload retain the original basis (%s)', async initial => {
    const f = await plannerGridFixture(initial);
    await f.executeGrid(250);
    const exporter = await loadAssetGlbExporter();
    const exported = await exporter.exportAssetGlb(f.viewer.currentModelRoot!, 'Plant');
    await f.handback(new Uint8Array(exported));
    expect(f.gridValue()).toBe(250);
    await f.store.document.undo();
    expect(f.gridValue()).toBe(initial);
    expect(getSceneSettings((await reloadPhysics(await f.bake())).root)?.gridSizeMm).toBe(initial);
    await f.store.document.redo();
    expect(f.gridValue()).toBe(250);
  });

  it('pins concurrent predecessors, materialisation and inverse including field removal', async () => {
    const f = await plannerGridFixture();
    await Promise.all([f.executeGrid(250), f.executeGrid(125)]);
    const ops = f.store.document.ops as SetSceneSettingOp[];
    expect(ops.map(op => [op.value, op.prev])).toEqual([[250, null], [125, 250]]);
    expect(sceneSettingsBeforeOps(ops)).toEqual({ gridSizeMm: null });
    expect(inverseOp(ops[1])).toMatchObject({ field: 'gridSizeMm', value: 250, prev: 125 });
    expect(materialise([inverseOp(ops[0])]).sceneSettings).toEqual({ gridSizeMm: null });
    await f.store.document.undo();
    expect(f.layout.gridSizeMm).toBe(250);
    await f.store.document.undo();
    expect(f.gridValue()).toBeUndefined();
  });

  it('a queued edit refuses a different document with the same root path', async () => {
    const f = await plannerGridFixture(750);
    let release!: () => void, arrived!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { arrived = resolve; });
    const held = f.store.document.runExclusive(() => blocked);
    const applyPlanned = f.store.document.applyPlanned.bind(f.store.document);
    vi.spyOn(f.store.document, 'applyPlanned').mockImplementation(plan => { arrived(); return applyPlanned(plan); });
    const pending = f.executeGrid(250);
    await reached;
    const previous = f.viewer.currentModelRoot!;
    const replacement = previous.clone(); // identical path, different document/root identity
    Object.assign(f.viewer, { currentModelRoot: replacement, documentOpenId: 2 });
    release(); await held;
    expect(await pending).toMatchObject({ ok: false, reason: expect.any(String) });
    expect(getSceneSettings(previous)?.gridSizeMm).toBe(750);
    expect(getSceneSettings(replacement)?.gridSizeMm).toBe(750);
    expect(f.store.document.opCount).toBe(0);
  });
});
