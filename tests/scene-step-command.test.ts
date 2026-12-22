// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2330 Phase 3a (finding 4) — `scene.setFixedTimeStepHz` is a registered DOCUMENT edit.
 *
 *  - one `setSceneSetting` op = one history step; undo / redo restore the live root
 *    block (commands-mcp 2, 3);
 *  - the rule is on the argument: `hz` must be a schema option; the refusal is the same
 *    string for UI and MCP and leaves no history (commands-mcp 1, inspector-editors 4);
 *  - an MCP call records ONE macro line with the resolved rate (commands-mcp 6);
 *  - the loop is not touched mid-run: the step waits for the next reset (`pendingReset`,
 *    inspector-editors 6);
 *  - `component.setFields` refuses the field and names the command (the scene root is
 *    no glTF node a generic field op could persist).
 */

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Group } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { getActiveAssetContext, setActiveAssetContext, type ActiveAssetContext } from '../src/core/editor/active-asset-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSceneSettingsCommandsRegistered, SET_FIXED_TIME_STEP_HZ_COMMAND } from '../src/core/hmi/scene-settings-commands';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import type { SceneStore } from '../src/core/hmi/scene/scene-store';
import { viewerSceneStores } from '../src/core/rv-viewer-scene-stores';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { storedSimStepHz } from '../src/core/engine/rv-sim-step';
import { fieldWriteCommandOf } from '../src/core/engine/rv-component-registry';
import { MacroRecorder, macroBookOf, type RvMacroCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { fieldRejection } from '../src/core/hmi/component-commands';

let previousStore: SceneStore | null;
let previousAsset: ActiveAssetContext | null;
let viewer: RVViewer & { loop: SimulationLoop };
let root: Group;
let doc: RvDocument;
let registry: CommandRegistry;
let recorder: MacroRecorder;

beforeEach(() => {
  previousStore = getSceneStore();
  previousAsset = getActiveAssetContext(); setActiveAssetContext(null);
  root = new Group();
  root.name = 'Plant';
  root.userData.realvirtual = { SceneSettings: { gridSizeMm: 500, physicsEnabled: true } };
  const nodes = new NodeRegistry();
  nodes.registerNode('Plant', root);
  viewer = {
    registry: nodes, currentModelRoot: root, modes: { activeMode: 'hmi' }, loop: new SimulationLoop(), simTime: 3,
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) },
    getPlugin: () => undefined, on: () => () => {}, emit: vi.fn(),
    signalStore: null, drives: [], transportManager: null,
  } as unknown as RVViewer & { loop: SimulationLoop };
  doc = new RvDocument({ id: 'step-document', name: 'Plant', mode: 'scene', executor: new RvUnifiedExecutor(viewer, 'scene') });
  const fake = {
    document: doc, acceptsOps: true, applyOp: doc.applyOp.bind(doc), subscribe: () => () => {},
  } as unknown as SceneStore;
  setSceneStore(fake);
  const previousViewerStore = viewerSceneStores.get(viewer);
  // Commands resolve the store per viewer since plan-2776 (516dd3108).
  viewerSceneStores.set(viewer, fake);
  onTestFinished(() => {
    if (previousViewerStore) viewerSceneStores.set(viewer, previousViewerStore);
    else viewerSceneStores.delete(viewer);
  });
  registry = new CommandRegistry();
  ensureSceneSettingsCommandsRegistered(registry);
  recorder = new MacroRecorder();
});

afterEach(() => {
  recorder.stop();
  setSceneStore(previousStore!);
  setActiveAssetContext(previousAsset);
});

describe('scene.setFixedTimeStepHz', () => {
  it('is one undoable document step, waits for the next reset, and keeps the other fields', async () => {
    const r = await registry.execute(SET_FIXED_TIME_STEP_HZ_COMMAND, { hz: 250 }, { origin: 'ui', viewer });
    expect(r).toMatchObject({ ok: true, value: { hz: 250, previousHz: null, runningHz: 60, changed: true, pendingReset: true } });
    expect(doc.opCount).toBe(1);
    expect(storedSimStepHz(root)).toBe(250);
    expect((root.userData.realvirtual as { SceneSettings: Record<string, unknown> }).SceneSettings)
      .toEqual({ gridSizeMm: 500, physicsEnabled: true, fixedTimeStepHz: 250 });
    expect(materialise(doc.ops).sceneSettings).toEqual({ fixedTimeStepHz: 250 });
    // The loop is not switched mid-run.
    expect(viewer.loop.fixedTimeStepHz).toBe(60);

    await doc.undo();
    expect(doc.opCount).toBe(0);
    expect(storedSimStepHz(root)).toBeUndefined();
    await doc.redo();
    expect(storedSimStepHz(root)).toBe(250);

    // Same value again: no second history step.
    const same = await registry.execute(SET_FIXED_TIME_STEP_HZ_COMMAND, { hz: 250 }, { origin: 'mcp', viewer });
    expect(same).toMatchObject({ ok: true, value: { changed: false } });
    expect(doc.opCount).toBe(1);
  });

  it.each([[123], [0], [5000], [Number.NaN]])('refuses hz=%s with the same reason for UI and MCP, without history', async (hz) => {
    await registry.preload([SET_FIXED_TIME_STEP_HZ_COMMAND]);
    const reason = 'hz must be one of 60, 100, 250, 500, 1000';
    expect(registry.enabled(SET_FIXED_TIME_STEP_HZ_COMMAND, { hz }, viewer)).toMatchObject({ reason });
    for (const origin of ['ui', 'mcp'] as const) {
      expect(await registry.execute(SET_FIXED_TIME_STEP_HZ_COMMAND, { hz }, { origin, viewer }))
        .toMatchObject({ ok: false, reason });
    }
    expect(doc.opCount).toBe(0);
    expect(storedSimStepHz(root)).toBeUndefined();
  });

  it('refuses without a loaded model', async () => {
    (viewer as unknown as { currentModelRoot: null }).currentModelRoot = null;
    expect(await registry.execute(SET_FIXED_TIME_STEP_HZ_COMMAND, { hz: 250 }, { origin: 'mcp', viewer }))
      .toMatchObject({ ok: false, reason: 'No model is loaded' });
  });

  it('records one macro line with the resolved rate', async () => {
    const book = macroBookOf(doc);
    recorder.start(doc, book, 'step', { name: 'Plant' });
    const result = await runCommandStep({
      command: SET_FIXED_TIME_STEP_HZ_COMMAND, args: { hz: 1000 }, registry, recorder, viewer,
    });
    expect(result.recorded).toBe(true);
    recorder.stop();
    const line = book.macros.get('step')!.steps[0] as RvMacroCommandStep;
    expect(line.command).toBe(SET_FIXED_TIME_STEP_HZ_COMMAND);
    expect(line.args).toEqual({ hz: 1000 });
  });

  it('is the only writer of the field: component.setFields names the command', () => {
    expect(fieldWriteCommandOf('SceneSettings', 'fixedTimeStepHz')).toBe(SET_FIXED_TIME_STEP_HZ_COMMAND);
    const data = (root.userData.realvirtual as { SceneSettings: Record<string, unknown> }).SceneSettings;
    expect(fieldRejection('SceneSettings', 'fixedTimeStepHz', 250, data))
      .toBe(`Field "fixedTimeStepHz" is set with the command ${SET_FIXED_TIME_STEP_HZ_COMMAND}`);
    // Grid edits have their own document command too (plan-2523).
    expect(fieldRejection('SceneSettings', 'gridSizeMm', 250, data)).toBe(
      'Field "gridSizeMm" is set with the command planner.setGridSize');
    expect(storedSimStepHz(root)).toBeUndefined();
  });
});
