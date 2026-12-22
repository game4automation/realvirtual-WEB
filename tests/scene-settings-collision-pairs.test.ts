// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { RVViewer } from '../src/core/rv-viewer';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { getSceneSettings } from '../src/core/engine/rv-asset-reference';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import { getFieldDescriptor } from '../src/core/engine/rv-component-registry';
import { ensureDefaultSceneExtras, parseGlbChunks, rebuildGlbWithJson } from '../src/core/persistence/rv-glb-chunks';
import { scenePhysicsFixture, physicsBlock, reloadPhysics } from './helpers/scene-physics-fixture';
import { modelSettingsFixture } from './helpers/model-settings-fixture';
import {
  SET_COLLISION_PAIRS_COMMAND as PAIRS, SET_COLLISION_START_TOLERANCE_COMMAND as TOLERANCE,
  COLLISION_SETTINGS_EFFECT, COLLISION_AUTOMATIC_UNAVAILABLE, ensureSceneSettingsCommandsRegistered,
} from '../src/core/hmi/scene-settings-commands';
import { materialise, sceneSettingsBeforeOps, type SetSceneSettingOp } from '../src/core/hmi/scene/rv-scene-edits';
import { describeRvOp, type RvSceneOp } from '../src/core/ops/rv-unified-ops';
import { applyForward } from '../src/core/hmi/scene/rv-scene-executors';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { MacroRecorder, macroBookOf, type RvMacroCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { SceneSettingsCollisionToleranceFieldRenderer } from '../src/core/hmi/rv-scene-settings-field-renderer';
import { isGroupedModelSettingsType } from '../src/core/hmi/model-settings/model-settings-entries';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import '../src/core/hmi/rv-scene-settings-field-renderer-lazy';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function featureBuild(viewer: RVViewer, commercial: boolean) {
  const features = new FeatureLoader(viewer), activate = vi.fn(), load = vi.fn(async () => ({ activate }));
  if (commercial) features.define({ id: 'collision-derive', label: 'Collision derivation',
    activation: [], origin: 'commercial', load });
  Object.assign(viewer, { features });
  const ensure = vi.spyOn(features, 'ensure');
  return { features, activate, load, ensure };
}

async function collisionFixture(initial: Record<string, unknown> = {}, commercial = true) {
  const f = await scenePhysicsFixture();
  const chunks = parseGlbChunks(f.bytes), extras = ensureDefaultSceneExtras(chunks.json);
  ((extras.realvirtual ??= {}) as Record<string, unknown>).SceneSettings = { ...initial, futureCollisionField: 'keep' };
  await f.handback(rebuildGlbWithJson(chunks));
  const feature = featureBuild(f.viewer, commercial);
  const collisionManager = { candidateProvider: null, setCandidateProvider: vi.fn(), invalidate: vi.fn() };
  Object.assign(f.viewer, { collisionManager });
  const execute = (id: string, args: Record<string, unknown>) => f.registry.execute(id, args, { origin: 'mcp', viewer: f.viewer });
  return { ...f, feature, collisionManager, execute,
    block: () => f.viewer.currentModelRoot!.userData.realvirtual.SceneSettings as Record<string, unknown> };
}

describe('collision SceneSettings commands (plan-2522 Phase 1c)', () => {
  it.each([
    ['collisionPairs', 'Unexpected', PAIRS, { value: 'Marked' }],
    ['collisionStartToleranceMm', '0.5', TOLERANCE, { mm: 0.75 }],
    ['collisionStartToleranceDeg', { unexpected: true }, TOLERANCE, { deg: 0.2 }],
  ] as const)('preserves raw %s on unrelated save/reload and replace/handback/undo', async (field, raw, command, args) => {
    const f = await collisionFixture({ [field]: raw });
    await f.execute(TOLERANCE, field === 'collisionStartToleranceMm' ? { deg: 0.3 } : { mm: 1 });
    let saved = await f.bake();
    expect(physicsBlock(saved)?.[field]).toEqual(raw);
    expect((await reloadPhysics(saved)).root.userData.realvirtual.SceneSettings[field]).toEqual(raw);
    await f.handback(saved);
    expect(await f.execute(command, args)).toMatchObject({ ok: true, value: { changed: true } });
    await f.handback(await f.bake());
    await f.store.document.undo();
    expect(f.block()[field]).toEqual(raw);
    saved = await f.bake();
    expect(physicsBlock(saved)?.[field]).toEqual(raw);
    expect((await reloadPhysics(saved)).root.userData.realvirtual.SceneSettings[field]).toEqual(raw);
    await f.store.document.redo();
    expect(physicsBlock(await f.bake())?.[field]).not.toEqual(raw);
    await f.execute(command, command === PAIRS ? { value: null } : field.endsWith('Mm') ? { mm: null } : { deg: null });
    expect(physicsBlock(await f.bake())).not.toHaveProperty(field);
  });

  it.each([
    [PAIRS, { value: 'Automatic' }, 'collisionPairs', 'Automatic'],
    [PAIRS, { value: 'Marked' }, 'collisionPairs', 'Marked'],
    [TOLERANCE, { mm: 0.75 }, 'collisionStartToleranceMm', 0.75],
    [TOLERANCE, { deg: 0.2 }, 'collisionStartToleranceDeg', 0.2],
  ] as const)('%s %j: edit, save/reload, handback, undo/save/reload, redo', async (id, args, field, value) => {
    const f = await collisionFixture();
    expect(f.registry.get(id)).toMatchObject({ available: true, readOnly: false, macro: true, toolClass: 'edit' });
    expect(await f.execute(id, args)).toMatchObject({ ok: true, value: { changed: true, message: COLLISION_SETTINGS_EFFECT } });
    expect(f.store.document.opCount).toBe(1); expect(f.store.document.dirty).toBe(true);
    expect(f.block()[field]).toBe(value);
    expect(materialise(f.store.document.ops).sceneSettings).toEqual({ [field]: value });
    expect(describeRvOp(f.store.document.ops[0])).toMatch(/collision/i);
    const saved = await f.bake();
    expect(getSceneSettings((await reloadPhysics(saved)).root)?.[field]).toBe(value);
    await f.handback(saved);
    expect(sceneSettingsBeforeOps(f.store.document.ops)).toEqual({ [field]: null });
    await f.store.document.undo();
    expect(f.block()).not.toHaveProperty(field);
    expect(physicsBlock(await f.bake())).not.toHaveProperty(field);
    await f.store.document.redo();
    expect(getSceneSettings((await reloadPhysics(await f.bake())).root)?.[field]).toBe(value);
    expect(await f.execute(id, args)).toMatchObject({ ok: true, value: { changed: false } });
    expect(f.store.document.opCount).toBe(1);
    expect(physicsBlock(await f.bake())?.futureCollisionField).toBe('keep');
    // A committed Automatic edit prepares code; undo/redo and no-op edits do not.
    if (field === 'collisionPairs' && value === 'Automatic') {
      expect(f.feature.ensure).toHaveBeenCalledTimes(1); expect(f.feature.load).toHaveBeenCalledTimes(1);
    } else {
      expect(f.feature.ensure).not.toHaveBeenCalled(); expect(f.feature.load).not.toHaveBeenCalled();
    }
    expect(f.collisionManager.setCandidateProvider).not.toHaveBeenCalled();
    expect(f.collisionManager.invalidate).not.toHaveBeenCalled();
  });

  it.each([
    [PAIRS, { value: null }, 'collisionPairs', 'Automatic'],
    [TOLERANCE, { mm: null }, 'collisionStartToleranceMm', 0.75],
    [TOLERANCE, { deg: null }, 'collisionStartToleranceDeg', 0.2],
  ] as const)('null removes %s %j and undo restores the stored value', async (id, args, field, previous) => {
    const f = await collisionFixture({ [field]: previous });
    expect(await f.execute(id, args)).toMatchObject({ ok: true, value: { changed: true } });
    expect(f.block()).not.toHaveProperty(field);
    expect(physicsBlock(await f.bake())).not.toHaveProperty(field);
    await f.handback(await f.bake());
    await f.store.document.undo();
    expect(getSceneSettings((await reloadPhysics(await f.bake())).root)?.[field]).toBe(previous);
    await f.store.document.redo();
    expect(physicsBlock(await f.bake())).not.toHaveProperty(field);
  });

  it('changes both tolerances atomically in one history step and records only supplied axes', async () => {
    const f = await collisionFixture();
    await f.execute(TOLERANCE, { mm: 0.8, deg: 0.3 });
    expect(f.store.document.opCount).toBe(1);
    expect(materialise(f.store.document.ops).sceneSettings).toEqual({ collisionStartToleranceMm: 0.8, collisionStartToleranceDeg: 0.3 });
    await f.handback(await f.bake());
    await f.store.document.undo();
    expect(physicsBlock(await f.bake())).not.toHaveProperty('collisionStartToleranceMm');
    expect(physicsBlock(await f.bake())).not.toHaveProperty('collisionStartToleranceDeg');
    await f.store.document.redo();
    expect(getSceneSettings((await reloadPhysics(await f.bake())).root)).toMatchObject({ collisionStartToleranceMm: 0.8, collisionStartToleranceDeg: 0.3 });
    await f.execute(TOLERANCE, { mm: null });
    expect(f.block()).toMatchObject({ collisionStartToleranceDeg: 0.3 });
    expect(f.block()).not.toHaveProperty('collisionStartToleranceMm');
    const recorder = new MacroRecorder(), book = macroBookOf(f.store.document);
    recorder.start(f.store.document, book, 'collision', { name: 'Plant' });
    try {
      for (const [command, args] of [[PAIRS, { value: 'Automatic' }], [TOLERANCE, { mm: 0.9, deg: null }]] as const) {
        expect(await runCommandStep({ command, args, registry: f.registry, recorder, viewer: f.viewer })).toMatchObject({ recorded: true });
      }
      expect(book.macros.get('collision')!.steps.map(step => (step as RvMacroCommandStep).args))
        .toEqual([{ value: 'Automatic' }, { mm: 0.9, deg: null }]);
    } finally { recorder.stop(); }
  });

  it.each(['ui', 'mcp'] as const)('Community refuses Automatic for %s but preserves a loaded value and allows Marked/null/tolerances', async origin => {
    const f = await collisionFixture({ collisionPairs: 'Automatic', collisionStartToleranceMm: 0.5 }, false);
    expect(f.feature.features.isDeclared('collision-derive')).toBe(false);
    expect(await f.registry.execute(PAIRS, { value: 'Automatic' }, { origin, viewer: f.viewer }))
      .toMatchObject({ ok: false, reason: COLLISION_AUTOMATIC_UNAVAILABLE });
    expect(f.store.document.opCount).toBe(0);
    await f.execute(TOLERANCE, { mm: 1, deg: 0.2 });
    expect(getSceneSettings((await reloadPhysics(await f.bake())).root)?.collisionPairs).toBe('Automatic');
    await f.execute(PAIRS, { value: 'Marked' });
    await f.store.document.undo(); // restoring a loaded commercial value must not run the command gate
    expect(physicsBlock(await f.bake())?.collisionPairs).toBe('Automatic');
    expect(await f.execute(PAIRS, { value: null })).toMatchObject({ ok: true });
    expect(physicsBlock(await f.bake())).not.toHaveProperty('collisionPairs');
    expect(f.feature.ensure).not.toHaveBeenCalled(); expect(f.feature.load).not.toHaveBeenCalled();
  });

  it('refuses invalid enum values and non-positive/non-finite tolerances before any edit', async () => {
    const f = await collisionFixture();
    for (const value of [undefined, 'automatic', 'Off', 1, true, {}]) {
      expect(await f.execute(PAIRS, { value })).toMatchObject({ ok: false, reason: 'value must be Marked, Automatic or null' });
    }
    for (const axis of ['mm', 'deg']) for (const value of [0, -1, NaN, Infinity, -Infinity, '0.5', true]) {
      expect(await f.execute(TOLERANCE, { [axis]: value })).toMatchObject({ ok: false, reason: `${axis} must be a finite number greater than 0 or null` });
    }
    expect(await f.execute(TOLERANCE, {})).toMatchObject({ ok: false, reason: 'Provide mm or deg' });
    expect(await f.execute(TOLERANCE, { mm: 1, deg: 0 })).toMatchObject({ ok: false });
    expect(f.store.document.opCount).toBe(0);
    expect(f.block()).toEqual({ futureCollisionField: 'keep' });
  });

  it.each([PAIRS, TOLERANCE])('%s obeys busy/read-only gates and generic setFields names its owner', async command => {
    const f = await collisionFixture();
    const args = command === PAIRS ? { value: 'Marked' } : { mm: 0.5 };
    const busy = vi.spyOn(f.store, 'acceptsOps', 'get').mockReturnValue(false);
    expect(await f.execute(command, args)).toMatchObject({ ok: false, reason: 'The document is busy' });
    busy.mockRestore();
    const release = setViewLockPolicy({ readOnlyInspector: true });
    try { expect(await f.execute(command, args)).toMatchObject({ ok: false }); } finally { release(); }
    ensureComponentCommandsRegistered(f.registry);
    vi.spyOn(f.viewer, 'getPlugin').mockReturnValue(new RvExtrasEditorPlugin() as never);
    const path = f.viewer.registry!.getPathForNode(f.viewer.currentModelRoot!)!;
    for (const field of command === PAIRS ? ['collisionPairs'] : ['collisionStartToleranceMm', 'collisionStartToleranceDeg']) {
      expect(await f.execute('component.setFields', { path, type: 'SceneSettings', props: JSON.stringify({ [field]: command === PAIRS ? 'Marked' : 1 }) }))
        .toMatchObject({ ok: true, value: { applied: {}, rejected: [{ field, reason: `Field "${field}" is set with the command ${command}` }] } });
    }
    expect(f.store.document.opCount).toBe(0);
  });

  it('serializes concurrent predecessors and replays persisted operations in Community without runtime side effects', async () => {
    const f = await collisionFixture();
    await f.registry.preload([PAIRS]);
    await Promise.all(['Automatic', 'Marked', null].map(value => f.execute(PAIRS, { value })));
    const ops = f.store.document.ops as SetSceneSettingOp[];
    expect(ops.map(op => [op.value, op.prev])).toEqual([['Automatic', null], ['Marked', 'Automatic'], [null, 'Marked']]);
    const replay = JSON.parse(JSON.stringify(ops.slice(0, 1))) as RvSceneOp[];
    const loadsBeforeReplay = f.feature.load.mock.calls.length;
    featureBuild(f.viewer, false);
    const ensure = vi.spyOn(f.viewer.features, 'ensure');
    for (const op of replay) await applyForward(op, { viewer: f.viewer });
    expect(f.block().collisionPairs).toBe('Automatic');
    expect(f.store.document.opCount).toBe(3);
    expect(ensure).not.toHaveBeenCalled(); expect(f.feature.load).toHaveBeenCalledTimes(loadsBeforeReplay);
    expect(f.collisionManager.candidateProvider).toBeNull();
    expect(f.collisionManager.setCandidateProvider).not.toHaveBeenCalled();
    expect(f.collisionManager.invalidate).not.toHaveBeenCalled();
  });
});

async function choose(label: string) {
  fireEvent.mouseDown(await screen.findByRole('combobox', { name: 'collisionPairs' }));
  fireEvent.click(await screen.findByRole('option', { name: label }));
}

// plan-2527: the Model settings group (plan-2523) is a development feature behind the gate
// modelSettings.topNode. The inspector cases below exercise that group, so they release it;
// the fallback without the gate is covered by the last case of this block.
describe('collision settings inspector', () => {
  beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
  afterEach(() => vi.unstubAllGlobals());

  it('without the Model settings gate the collision fields stay in the ordinary SceneSettings section (2522 is stable)', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    // Not grouped: the root inspector lists SceneSettings with all its fields, as before plan-2523 ...
    expect(isGroupedModelSettingsType('SceneSettings')).toBe(false);
    // ... and the 2522 renderers are field-level registrations, so they draw there as well.
    for (const field of ['collisionPairs', 'collisionStartToleranceMm', 'collisionStartToleranceDeg']) {
      expect(fieldRendererRegistry.getRenderer('SceneSettings', field), field).not.toBeNull();
    }
    vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']);
    expect(isGroupedModelSettingsType('SceneSettings')).toBe(true);
  });

  it('routes selection and both numeric fields through their typed owners and follows schema visibility', async () => {
    const f = await modelSettingsFixture();
    const feature = featureBuild(f.viewer, true);
    ensureSceneSettingsCommandsRegistered(); await commandRegistry.preload([PAIRS, TOLERANCE]);
    await ensureUiMeta();
    f.mount();
    // Wait for the async inspector render to reflect the commercial tier check, without the Community hint.
    expect(await screen.findByText(COLLISION_SETTINGS_EFFECT, { exact: true }, { timeout: 5000 })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'collisionStartToleranceMm' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'collisionStartToleranceDeg' })).toBeNull();
    await choose('Automatic');
    await waitFor(() => expect(getSceneSettings(f.root)?.collisionPairs).toBe('Automatic'));
    for (const [field, value] of [['collisionStartToleranceMm', '0.75'], ['collisionStartToleranceDeg', '0.2']]) {
      const input = await screen.findByRole('textbox', { name: field });
      fireEvent.change(input, { target: { value } }); fireEvent.keyDown(input, { key: 'Enter' });
      await waitFor(() => expect(f.root.userData.realvirtual.SceneSettings[field]).toBe(Number(value)));
    }
    await choose('Viewer default (Marked roles)');
    await waitFor(() => expect(f.root.userData.realvirtual.SceneSettings).not.toHaveProperty('collisionPairs'));
    expect(feature.ensure).toHaveBeenCalledTimes(1); expect(feature.load).toHaveBeenCalledTimes(1);
    await act(async () => { await f.doc.document.undo(); });
    expect(getSceneSettings(f.root)?.collisionPairs).toBe('Automatic');
  });

  it('Community displays a loaded Automatic unchanged, disables that choice and offers the commercial hint', async () => {
    const f = await modelSettingsFixture();
    f.root.userData.realvirtual.SceneSettings = { collisionPairs: 'Automatic' };
    ensureSceneSettingsCommandsRegistered(); await commandRegistry.preload([PAIRS]);
    f.mount();
    expect(await screen.findByText(`${COLLISION_SETTINGS_EFFECT}. ${COLLISION_AUTOMATIC_UNAVAILABLE}`)).toBeTruthy();
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: 'collisionPairs' }));
    expect(await screen.findByRole('option', { name: 'Automatic' })).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByRole('option', { name: 'Marked roles' }));
    await waitFor(() => expect(getSceneSettings(f.root)?.collisionPairs).toBe('Marked'));
  });

  it.each(['collisionStartToleranceMm', 'collisionStartToleranceDeg'])('%s refuses bad drafts at the standard numeric input', async fieldName => {
    const f = await collisionFixture();
    const onEdit = vi.fn();
    render(createElement(SceneSettingsCollisionToleranceFieldRenderer, { value: undefined, fieldName,
      componentType: 'SceneSettings', nodePath: '', viewer: f.viewer, signalStore: null, onEdit }));
    expect(getFieldDescriptor('SceneSettings', fieldName)?.exclusiveMin).toBe(0);
    expect(screen.getByText('> 0')).toBeTruthy();
    expect(screen.getByText(fieldName.endsWith('Mm') ? 'mm' : 'deg')).toBeTruthy();
    const input = screen.getByRole('textbox', { name: fieldName });
    for (const value of ['0', '-0.1', 'Infinity', '1e999']) {
      fireEvent.change(input, { target: { value } }); fireEvent.keyDown(input, { key: 'Enter' });
      expect(onEdit).not.toHaveBeenCalled();
    }
    fireEvent.change(input, { target: { value: '0.25' } }); fireEvent.keyDown(input, { key: 'Enter' });
    expect(onEdit).toHaveBeenCalledWith(0.25);
  });
});
