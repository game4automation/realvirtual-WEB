// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenePhysicsFixture, physicsBlock, reloadPhysics } from './helpers/scene-physics-fixture';
import { SET_PHYSICS_ENABLED_COMMAND, PHYSICS_ENABLED_EFFECT } from '../src/core/hmi/scene-settings-commands';
import { editsBeyondAuthoredTree, materialise, inverseOp, sceneSettingsBeforeOps, type SetSceneSettingOp } from '../src/core/hmi/scene/rv-scene-edits';
import { getSceneSettings } from '../src/core/engine/rv-asset-reference';
import { getFieldDescriptor } from '../src/core/engine/rv-component-registry';
import { physicsInputs, physicsRegistry, physicsSettings } from '../src/core/engine/rv-physics-registry';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { MacroRecorder, macroBookOf, type RvMacroCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { loadAssetGlbExporter } from '../src/core/editor/rv-asset-glb-export-loader';

afterEach(() => vi.restoreAllMocks());

describe('scene.setPhysicsEnabled (plan-2523 §9.3)', () => {
  it('declares one macro-recorded edit command and preserves the schema absence semantics', async () => {
    const f = await scenePhysicsFixture();
    expect(f.registry.get(SET_PHYSICS_ENABLED_COMMAND)).toMatchObject({ macro: true, toolClass: 'edit', readOnly: false });
    const descriptor = getFieldDescriptor('SceneSettings', 'physicsEnabled');
    expect(descriptor).toMatchObject({ type: 'boolean', unsetLabel: 'Viewer default' });
    expect(descriptor?.default).toBeUndefined();
  });

  it.each([true, false, null] as const)('%s: one step, undo/redo, save/reload and undo/save/reload', async value => {
    const initial = value === null ? true : null;
    const f = await scenePhysicsFixture(initial);
    const running = { settings: { ...physicsSettings }, inputs: { ...physicsInputs }, provider: physicsRegistry.provider };
    const hz = f.viewer.loop.fixedTimeStepHz;
    const result = await f.execute(value);
    expect(result).toMatchObject({ ok: true, value: { value, previousValue: initial, changed: true, message: PHYSICS_ENABLED_EFFECT } });
    expect(f.store.document.opCount).toBe(1);
    expect(f.store.document.dirty).toBe(true);
    expect(f.value()).toBe(value ?? undefined);
    expect(materialise(f.store.document.ops).sceneSettings).toEqual({ physicsEnabled: value });
    expect(physicsSettings).toEqual(running.settings); expect(physicsInputs).toEqual(running.inputs);
    expect(physicsRegistry.provider).toBe(running.provider); expect(f.viewer.loop.fixedTimeStepHz).toBe(hz);
    const saved = await f.bake();
    expect(getSceneSettings((await reloadPhysics(saved)).root)?.physicsEnabled).toBe(value ?? undefined);
    if (value === null) expect(physicsBlock(saved)).not.toHaveProperty('physicsEnabled');
    // The returned GLB already contains the edited value; the op's prev stays the basis.
    await f.handback(saved);
    expect(f.value()).toBe(value ?? undefined);
    await f.store.document.undo();
    expect(f.store.document.opCount).toBe(0); expect(f.value()).toBe(initial ?? undefined);
    const undone = await f.bake();
    expect(getSceneSettings((await reloadPhysics(undone)).root)?.physicsEnabled).toBe(initial ?? undefined);
    if (initial === null) expect(physicsBlock(undone)).not.toHaveProperty('physicsEnabled');
    await f.store.document.redo();
    expect(f.value()).toBe(value ?? undefined);
    expect(getSceneSettings((await reloadPhysics(await f.bake())).root)?.physicsEnabled).toBe(value ?? undefined);
    expect(await f.execute(value)).toMatchObject({ ok: true, value: { changed: false } });
    expect(f.store.document.opCount).toBe(1);
    expect(physicsSettings).toEqual(running.settings); expect(physicsInputs).toEqual(running.inputs);
  });

  it('creates a missing SceneSettings block on the first edit without adding other fields live', async () => {
    const f = await scenePhysicsFixture();
    expect(physicsBlock(f.bytes)).toBeUndefined();
    expect(f.viewer.currentModelRoot!.userData.realvirtual?.SceneSettings).toBeUndefined();
    await f.execute(false);
    expect(f.viewer.currentModelRoot!.userData.realvirtual.SceneSettings).toEqual({ physicsEnabled: false });
    expect(getSceneSettings((await reloadPhysics(await f.bake())).root)?.physicsEnabled).toBe(false);
  });

  it.each([[null], ['invalid authored boolean']])('null explicitly removes a stored non-boolean %s', async stored => {
    const f = await scenePhysicsFixture();
    const rv = (f.viewer.currentModelRoot!.userData.realvirtual ??= {});
    rv.SceneSettings = { physicsEnabled: stored };
    expect(await f.execute(null)).toMatchObject({ ok: true, value: { changed: true } });
    expect(f.viewer.currentModelRoot!.userData.realvirtual.SceneSettings).not.toHaveProperty('physicsEnabled');
    expect(physicsBlock(await f.bake())).not.toHaveProperty('physicsEnabled');
  });

  it.each([true, false, null] as const)('records one resolved macro line for %s', async value => {
    const f = await scenePhysicsFixture(value === null ? false : null);
    const book = macroBookOf(f.store.document), recorder = new MacroRecorder();
    recorder.start(f.store.document, book, 'physics', { name: 'Plant' });
    try {
      const result = await runCommandStep({ command: SET_PHYSICS_ENABLED_COMMAND, args: { value },
        registry: f.registry, recorder, viewer: f.viewer });
      expect(result.recorded).toBe(true);
      const steps = book.macros.get('physics')!.steps;
      expect(steps).toHaveLength(1);
      expect(steps[0] as RvMacroCommandStep).toMatchObject({ command: SET_PHYSICS_ENABLED_COMMAND, args: { value } });
    } finally { recorder.stop(); }
  });

  it.each(['ui', 'mcp'] as const)('refuses a busy document and restricted view for %s', async origin => {
    const f = await scenePhysicsFixture();
    const busy = vi.spyOn(f.store, 'acceptsOps', 'get').mockReturnValue(false);
    expect(await f.registry.execute(SET_PHYSICS_ENABLED_COMMAND, { value: true }, { viewer: f.viewer, origin }))
      .toMatchObject({ ok: false, reason: 'The document is busy' });
    busy.mockRestore();
    const release = setViewLockPolicy({ readOnlyInspector: true });
    try {
      expect(await f.registry.execute(SET_PHYSICS_ENABLED_COMMAND, { value: true }, { viewer: f.viewer, origin }))
        .toMatchObject({ ok: false, reason: expect.any(String) });
    } finally { release(); }
    expect(f.store.document.opCount).toBe(0); expect(f.value()).toBeUndefined();
  });

  it('uses the asset document and its lock; export hands the field back', async () => {
    const f = await scenePhysicsFixture();
    Object.assign(f.viewer, { modes: { activeMode: 'editor' } });
    const asset = scratchAssetDocument(f.viewer, 'Plant');
    setActiveAssetContext({ viewer: f.viewer, doc: asset });
    try {
      const lock = asset.tryLock('test-run')!;
      try { expect(await f.execute(true)).toMatchObject({ ok: false, reason: expect.any(String) }); }
      finally { asset.unlock(lock); }
      expect(asset.document.opCount).toBe(0);
      expect(await f.execute(false)).toMatchObject({ ok: true });
      expect(asset.document.opCount).toBe(1); expect(f.store.document.opCount).toBe(0);
      const exporter = await loadAssetGlbExporter();
      const residue = editsBeyondAuthoredTree(materialise(asset.document.ops));
      expect(residue.sceneSettings).toEqual({ physicsEnabled: false });
      const exported = await exporter.exportAssetGlb(f.viewer.currentModelRoot!, 'Plant');
      expect(getSceneSettings((await reloadPhysics(exported)).root)?.physicsEnabled).toBe(false);
      await asset.undo();
      const undone = await exporter.exportAssetGlb(f.viewer.currentModelRoot!, 'Plant');
      expect(getSceneSettings((await reloadPhysics(undone)).root)?.physicsEnabled).toBeUndefined();
    } finally { asset.dispose(); setActiveAssetContext(null); }
  });

  it('generic setFields names the owning command and writes nothing', async () => {
    const f = await scenePhysicsFixture(true);
    ensureComponentCommandsRegistered(f.registry);
    const overlay = new RvExtrasEditorPlugin();
    vi.spyOn(f.viewer, 'getPlugin').mockImplementation(id => id === 'rv-extras-editor' ? overlay as never : undefined);
    const registry = f.viewer.registry;
    if (!registry) throw new Error('Expected the loaded fixture to have a node registry');
    const path = registry.getPathForNode(f.viewer.currentModelRoot!)!;
    const reason = `Field "physicsEnabled" is set with the command ${SET_PHYSICS_ENABLED_COMMAND}`;
    for (const value of [true, false, null]) {
      expect(await f.registry.execute('component.setFields', { path, type: 'SceneSettings', props: JSON.stringify({ physicsEnabled: value }) },
        { origin: 'mcp', viewer: f.viewer })).toMatchObject({ ok: true, value: { applied: {}, rejected: [{ field: 'physicsEnabled', reason }] } });
    }
    expect(f.store.document.opCount).toBe(0); expect(f.value()).toBe(true);
  });

  it.each([[undefined], ['true'], [1], [{}], [[]]])('refuses invalid value %s without history', async value => {
    const f = await scenePhysicsFixture();
    expect(await f.registry.execute(SET_PHYSICS_ENABLED_COMMAND, { value }, { origin: 'mcp', viewer: f.viewer }))
      .toMatchObject({ ok: false, reason: 'value must be true, false or null' });
    expect(f.store.document.opCount).toBe(0);
  });

  it('serializes concurrent predecessors and pins inverse / first-prev semantics', async () => {
    const f = await scenePhysicsFixture();
    await f.registry.preload([SET_PHYSICS_ENABLED_COMMAND]);
    await Promise.all([f.execute(true), f.execute(false), f.execute(null)]);
    const ops = f.store.document.ops as SetSceneSettingOp[];
    expect(ops.map(op => [op.value, op.prev])).toEqual([[true, null], [false, true], [null, false]]);
    expect(sceneSettingsBeforeOps(ops)).toEqual({ physicsEnabled: null });
    expect(inverseOp(ops[1])).toMatchObject({ field: 'physicsEnabled', value: true, prev: false });
    await f.store.document.undo(); expect(f.value()).toBe(false);
    await f.store.document.undo(); expect(f.value()).toBe(true);
    await f.store.document.undo(); expect(f.value()).toBeUndefined();
  });
});
