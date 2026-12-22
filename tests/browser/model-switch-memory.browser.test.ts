// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// LOP #956. Run this file alone so Chromium's heap belongs to one viewer run.
import type { WebGLRenderer } from 'three';
import { expect, it } from 'vitest';
import { cdp, commands } from 'vitest/browser';
import { registerAllBehaviors } from '../../src/core/behaviors';
import { RVFreeBody } from '../../src/core/engine/rv-free-body';
import { physicsDiagnostics } from '../../src/core/engine/rv-physics-registry';
import { commandRegistry } from '../../src/core/hmi/rv-command-registry';
import { getSceneStore, setSceneStore } from '../../src/core/hmi/scene/scene-store-ref';
import { initSceneStore } from '../../src/core/hmi/scene/scene-store-singleton';
import { ensureViewCommandsRegistered, VIEW_VISUAL_PRESET_COMMAND } from '../../src/core/hmi/view-commands';
import { loadPublishedPresets } from '../../src/core/hmi/visual-presets';
import { getProjectStore, resetProjectStore } from '../../src/core/project/project-store';
import { documentsOf } from '../../src/core/project/rv-project-documents';
import type { RVViewer } from '../../src/core/rv-viewer';
import { createTestViewer } from '../helpers/create-test-viewer';

declare module 'vitest/browser' {
  interface BrowserCommands {
    switchMemoryOptions(): Promise<{ count: number; assert: boolean; snapshot: boolean }>;
    switchMemoryWorkerCount(): Promise<number>;
    switchMemorySnapshot(index: number): Promise<string>;
  }
}

// B = the FMU demo since 2026-12-22 (the Delta Picker left the public demo folder); the opt-in
// RV_SWITCH_ASSERT ratchet below was measured with the Delta Picker as B.
const models = ['DemoRealvirtualWeb.glb', 'fmu-demo.glb'];
const options = await commands.switchMemoryOptions();
const n = options.count;
if (!Number.isSafeInteger(n) || n < 1) throw new Error('RV_SWITCH_N must be a positive integer');

async function maxQuality(viewer: RVViewer) {
  await loadPublishedPresets();
  ensureViewCommandsRegistered();
  // RenderModeBar's Max Quality action uses the shipped Default, even if a local preset shadows it.
  const result = await commandRegistry.execute(
    VIEW_VISUAL_PRESET_COMMAND, { name: 'Default', source: 'shipped' }, { origin: 'ui', viewer },
  );
  if (!result.ok) throw new Error(`Max Quality failed: ${result.reason}`);
}

async function simulate(viewer: RVViewer) {
  // Keep the real render loop running. Slow software rendering can take more than a
  // wall second, so wait for a second of actual integration before sampling.
  const hz = 240;
  viewer.loop.switchFixedTimeStepHz(hz);
  const start = viewer.fixedStepCount;
  const deadline = performance.now() + 60_000;
  while (viewer.fixedStepCount - start < hz) {
    if (performance.now() > deadline) {
      throw new Error(`Simulation stalled after ${viewer.fixedStepCount - start} steps, holds: ${viewer.simulationPauseReasons}`);
    }
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  }
  return viewer.fixedStepCount - start;
}

interface HeapUsage { usedSize: number; totalSize: number }
interface Session { send(method: string): Promise<unknown> }

async function measure(viewer: RVViewer, session: Session, fixedSteps: number) {
  await session.send('HeapProfiler.collectGarbage');
  await session.send('HeapProfiler.collectGarbage');
  const { usedSize, totalSize } = await session.send('Runtime.getHeapUsage') as HeapUsage;
  const dedicatedWorkers = await commands.switchMemoryWorkerCount();

  const { info } = viewer.renderer as unknown as WebGLRenderer;
  let sceneObjects = 0;
  viewer.scene.traverse(() => { sceneObjects++; });
  const registry = viewer.registry?.size;
  const transport = viewer.transportManager;
  // Read the existing emitter and pick lists in place. Never keep a listener or node in a sample.
  let viewerListeners = 0;
  for (const set of viewer['listeners'].values()) viewerListeners += set.size;
  return {
    usedSize, totalSize,
    geometries: info.memory.geometries,
    textures: info.memory.textures,
    programs: info.programs!.length,
    sceneObjects,
    sceneChildren: viewer.scene.children.length,
    viewerListeners,
    // The viewer retains the PMREM texture, not a list of all allocated targets.
    environmentRenderTargetTextures: Number(!!viewer.scene.environment?.isRenderTargetTexture),
    registryNodes: registry?.nodes ?? 0,
    registryComponents: registry?.components ?? 0,
    pendingReferences: viewer.registry?.pendingRefCount() ?? 0,
    plugins: viewer.getPlugins().length,
    drives: viewer.drives.length,
    signals: viewer.signalStore?.size ?? 0,
    behaviorBindings: viewer.behaviors.getActiveBinds().length,
    mus: transport?.mus.length ?? 0,
    sources: transport?.sources.length ?? 0,
    sensors: transport?.sensors.length ?? 0,
    transportSurfaces: transport?.surfaces.length ?? 0,
    transportTickHooks: transport?.tickHooks.size ?? 0,
    raycastAuxTargets: viewer.raycastManager?.['_auxTargets'].length ?? 0,
    collisionBodies: viewer.collisionManager?.bodies.length ?? 0,
    freeBodies: RVFreeBody.bodies.length,
    physicsBodies: physicsDiagnostics.bodies,
    physicsKinematicBodies: physicsDiagnostics.kinematicBodies,
    physicsZones: physicsDiagnostics.zones,
    dedicatedWorkers,
    fixedSteps,
  };
}

type Metrics = Awaited<ReturnType<typeof measure>>;
interface Sample { index: number; model: string; metrics: Metrics }

// Least squares in switch units. Centering within each model gives the same
// linear trend with a separate intercept for each GLB's steady resource cost.
function slopes(samples: Sample[], adjustForModel: boolean) {
  const warm = samples.filter(s => s.index >= 5);
  const groups = adjustForModel ? models.map(model => warm.filter(s => s.model === model)) : [warm];
  const result = {} as Record<keyof Metrics, number | null>;
  for (const key of Object.keys(samples[0].metrics) as (keyof Metrics)[]) {
    let numerator = 0;
    let denominator = 0;
    for (const group of groups) {
      if (group.length < 2) continue;
      const mean = (group[0].index + group[group.length - 1].index) / 2;
      for (const { index, metrics } of group) {
        const dx = index - mean;
        numerator += dx * metrics[key];
        denominator += dx * dx;
      }
    }
    result[key] = denominator ? numerator / denominator : null;
  }
  return result;
}

it('measures retained memory across Max Quality document switches', async () => {
  const session = cdp() as unknown as Session;
  const samples: Sample[] = [];
  const previous = getSceneStore();
  const projects = getProjectStore();
  const handle = await createTestViewer('webgl', { antialias: true, ground: true });
  const { viewer } = handle;
  try {
    registerAllBehaviors(viewer.behaviors);
    await maxQuality(viewer);
    if (!await projects.openDemoProject()) throw new Error('Could not open the bundled demo project');
    const scenes = initSceneStore(viewer);
    projects.attachToSceneStore(scenes);
    const rows = documentsOf(projects.getProject());
    const docs = models.map(path => {
      const row = rows.find(doc => doc.path === path);
      if (!row) throw new Error(`Missing demo document ${path}`);
      return row;
    });

    // Same manifest lookup and SceneStore entry as web_document_open. Leave the
    // Vitest iframe URL alone. loadScene calls loadModel without the app's progress overlay.
    async function open(doc: typeof docs[number]) {
      await scenes.openDocument(doc.id, { updateUrl: false });
      await viewer.whenSceneReady();
      if (scenes.openDocumentId !== doc.id || !viewer.currentModelRoot) {
        throw new Error(`Document open did not complete for ${doc.path}`);
      }
      return simulate(viewer);
    }

    await session.send('HeapProfiler.enable');
    // Seed B so sample 1 already measures a real B -> A replacement.
    await open(docs[1]);
    for (let index = 1; index <= n; index++) {
      const doc = docs[(index - 1) % docs.length];
      const fixedSteps = await open(doc);
      viewer.loop.setPaused('switch-memory', true);
      try {
        const metrics = await measure(viewer, session, fixedSteps);
        samples.push({ index, model: doc.path, metrics });
        const snapshot = options.snapshot && (index === 1 || index === n)
          ? await commands.switchMemorySnapshot(index) : undefined;
        const listenersByEvent = Object.fromEntries(
          Array.from(viewer['listeners'], ([event, set]) => [event, set.size]),
        );
        console.log('SWITCHMEM ' + JSON.stringify({ index, model: doc.path, ...metrics, listenersByEvent, snapshot }));
      } finally {
        viewer.loop.setPaused('switch-memory', false);
      }
    }

    const perSwitch = slopes(samples, false);
    const modelAdjusted = slopes(samples, true);
    console.log('SWITCHMEM ' + JSON.stringify({
      summary: true, from: 5, to: n, heapUnit: 'bytes', perSwitch, modelAdjusted,
    }));
    expect(samples).toHaveLength(n);
    if (options.assert) {
      if (modelAdjusted.usedSize === null) throw new Error('RV_SWITCH_ASSERT requires RV_SWITCH_N >= 7');
      // Ratchet, not a target: measured ~0.16 MB/switch after the texture, listener and
      // Sound fixes (LOP #956/#1021), plus 0.5 MB margin. Lower it, never raise it.
      expect(modelAdjusted.usedSize, 'heap bytes per switch').toBeLessThan(700_000);
      expect(modelAdjusted.viewerListeners, 'viewer listeners per switch').toBe(0);
      // Allow one texture of noise across the run, not one leaked texture per switch.
      expect(Math.abs(modelAdjusted.textures!) * (n - 5), 'texture drift after warm-up').toBeLessThanOrEqual(1);
      expect(Math.abs(samples[2].metrics.textures - samples[0].metrics.textures), 'A → B → A').toBeLessThanOrEqual(1);
      for (const model of models) {
        const warm = samples.filter(s => s.index >= 5 && s.model === model);
        for (const { metrics } of warm) {
          expect(Math.abs(metrics.textures - warm[0].metrics.textures), model).toBeLessThanOrEqual(1);
        }
      }
      for (const key of ['geometries', 'sceneObjects', 'sceneChildren'] as const) {
        expect(modelAdjusted[key], `${key} per switch`).toBeLessThanOrEqual(0);
      }
      // Shader programs vary by ±1–2 with compile timing (44–46 measured); like textures,
      // allow at most one program of drift over the run, not one per switch.
      expect(Math.max(0, modelAdjusted.programs!) * (n - 5), 'program drift after warm-up').toBeLessThanOrEqual(1);
    }
  } finally {
    projects.detachFromSceneStore();
    const scenes = getSceneStore();
    if (scenes !== previous) scenes?.dispose();
    setSceneStore(previous!);
    handle.dispose();
    try {
      await projects.closeProject();
    } finally {
      resetProjectStore();
      await session.send('HeapProfiler.disable');
    }
  }
}, 180_000 + n * 90_000);
