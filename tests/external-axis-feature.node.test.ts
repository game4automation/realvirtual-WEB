// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2397 Phase 2 (test 9.6c, static part): the feature `external-axis` loads on demand and the engine never
 * pulls it into the startup graph (plugins 9, tier-boundary 7, NF8).
 */
import { readFileSync } from 'node:fs';
import { MAIN_BOOT_SOURCE_FILES } from './helpers/main-boot-sources';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { FeatureDefinition } from '../src/core/rv-feature-loader';
import { defineExternalAxisFeature, EXTERNAL_AXIS_FEATURE } from '../src/features/external-axis.register';
import { eagerGraphPaths, lfBytes } from './helpers/static-import-graph';
import { STARTUP_GRAPH_TIMEOUT_MS } from './helpers/startup-graph-timeout';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { externalAxisHooks, externalAxisOf } from '../src/core/engine/rv-external-axis-link';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { Object3D } from 'three';
import { VIEWER_SOURCE_FILES } from './helpers/viewer-source-files';
import { CORE_INDEX_FILE, parseCoreIndex } from '../scripts/lib/feature-index.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('feature external-axis', () => {
  // FIRST in the file on purpose: the module graph of this test file has not loaded the body yet.
  it('a model without ExternalAxis loads nothing; a model with one activates the feature before the first run (Feature-Trigger)', async () => {
    expect(externalAxisHooks()).toBeNull();
    const features = new FeatureLoader({} as never);
    defineExternalAxisFeature(features);
    // component types of a model without the component: no trigger, no load
    await features.ensureForComponentTypes(['Drive', 'RobotIK', 'IKPath', 'IKTarget']);
    expect(features.isActive(EXTERNAL_AXIS_FEATURE)).toBe(false);
    expect(externalAxisHooks()).toBeNull();
    const robot = new RVRobotIK(new Object3D());
    expect(externalAxisOf(robot)).toBeNull();           // F15: without the feature every robot answers null
    expect(features.pendingFeatureForComponentType('ExternalAxis')).toBe(EXTERNAL_AXIS_FEATURE);
    // a model WITH the component: the loader activates the feature, which installs the hooks synchronously on import
    await features.ensureForComponentTypes(['Drive', 'ExternalAxis']);
    expect(features.isActive(EXTERNAL_AXIS_FEATURE)).toBe(true);
    expect(features.pendingFeatureForComponentType('ExternalAxis')).toBeNull();
    const hooks = externalAxisHooks();
    expect(hooks).not.toBeNull();
    expect(typeof hooks!.solve).toBe('function');
    expect(typeof hooks!.createPathDriver).toBe('function');
    expect(typeof hooks!.authoringSolve).toBe('function');
    expect(typeof hooks!.reach).toBe('function');
    expect(externalAxisOf(robot)).toBeNull();           // loaded, but no link for this robot
  });

  it('declares the component activation with a lazy body and no startup or mode activation', () => {
    const definitions: FeatureDefinition[] = [];
    defineExternalAxisFeature({ define: (def: FeatureDefinition) => definitions.push(def) } as unknown as FeatureLoader);
    expect(definitions).toHaveLength(1);
    expect(definitions[0].id).toBe(EXTERNAL_AXIS_FEATURE);
    expect(definitions[0].activation).toEqual(['component:ExternalAxis']);
    const stub = readFileSync(resolve(ROOT, 'src/features/external-axis.register.ts'), 'utf8');
    expect(stub).toContain("load: () => import('./external-axis.body')");
    // plan-2703: the core host declares it through the generated index (CORE_FEATURES), not a hand list.
    expect(parseCoreIndex(readFileSync(resolve(ROOT, CORE_INDEX_FILE), 'utf8')).map((e) => e.binding)).toContain('defineExternalAxisFeature');
  });

  it('the host without a FeatureLoader (embed facade) loads the component through the lazy core list too', () => {
    expect(readFileSync(resolve(ROOT, 'src/core/engine/rv-lazy-core-components.ts'), 'utf8'))
      .toContain("ExternalAxis: () => import('./rv-external-axis')");
  });

  it('the startup graph holds the small read interface but neither the component, the solve nor the feature body', () => {
    // Every boot and viewer source file is an entry of the startup path (main.ts and rv-viewer.ts are split).
    const eager = [...MAIN_BOOT_SOURCE_FILES, ...VIEWER_SOURCE_FILES].flatMap(entry => eagerGraphPaths(resolve(ROOT, entry)));
    const has = (suffix: string) => eager.some(p => p.endsWith(suffix));
    expect(has('src/core/engine/rv-external-axis-link.ts')).toBe(true);
    expect(has('src/core/engine/rv-external-axis.ts')).toBe(false);
    expect(has('src/core/engine/rv-ik-external-solve.ts')).toBe(false);
    expect(has('src/features/external-axis.body.ts')).toBe(false);
    // NF8: the registry, the limits, the frame, the driver, the problem texts and the audit metadata load with the feature
    for (const lazy of ['rv-external-axis-registry.ts', 'rv-external-axis-frame.ts', 'rv-ik-path-external.ts', 'rv-ik-authoring-external.ts',
      'rv-ik-external-profile.ts', 'rv-external-axis-types.ts']) expect(has('src/core/engine/' + lazy), lazy).toBe(false);
    expect(has('src/core/hmi/external-axis-problems.ts')).toBe(false);
    for (const file of ['rv-ik-target-edit-external.ts', 'rv-external-axis-inspector-registration.tsx']) {
      expect(has('src/core/hmi/' + file), file).toBe(false);
      const engine = eagerGraphPaths(resolve(ROOT, 'src/features/external-axis.body.ts'));
      expect(engine.some(p => p.endsWith('/' + file)), file).toBe(false);
    }
    expect(has('src/core/engine/web-only-fields-audit.ts')).toBe(false);
    // plan-2510: its only consumer is the component section, which loads with the lazy property inspector
    expect(has('src/core/engine/web-only-fields.ts')).toBe(false);
    // the seam stays small: a slot, a null check and the listener set (review 2397 #11)
    expect(lfBytes(resolve(ROOT, 'src/core/engine/rv-external-axis-link.ts'))).toBeLessThan(2000);
  }, STARTUP_GRAPH_TIMEOUT_MS);

  it('the engine core imports the solve only through the hook, never as a value', () => {
    for (const file of ['src/core/engine/rv-ik-path.ts', 'src/core/engine/rv-robot-ik.ts', 'src/core/engine/rv-external-axis-link.ts']) {
      const text = readFileSync(resolve(ROOT, file), 'utf8');
      expect(text, file).not.toMatch(/^import \{[^}]*\} from '\.\/rv-ik-external-solve'/m);
      expect(text, file).not.toMatch(/from '\.\/rv-external-axis'/);
    }
  });
});


it('holds a declared rail path while feature activation hangs, then runs with the rail', async () => {
  const { buildRig, externalAxisRobotRef, SIX, RAIL } = await import('./helpers/external-axis-rig');
  const { setDeferredComponentHandler, clearDeferredComponentHandler } = await import('../src/core/engine/rv-component-types');
  const { registerExternalAxisLink, resetExternalAxisLinks } = await import('../src/core/engine/rv-external-axis-registry');
  const rig = buildRig(SIX(), RAIL, [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 1500 }], false);
  rig.railNode.userData.realvirtual.ExternalAxis = { Robot: externalAxisRobotRef(rig) };
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const loader = new FeatureLoader({} as never);
  loader.define({ id: 'external-axis', label: 'External axis', origin: 'core', activation: ['component:ExternalAxis'], load: async () => {
    await gate;
    return { activate: () => { registerExternalAxisLink({ robot: rig.path.robot!, drive: rig.rail, unusable: null }); } };
  } });
  const handler = loader.deferredComponentHandler();
  setDeferredComponentHandler(handler);
  try {
    handler.defer('ExternalAxis', 'test');
    rig.path.startPath();
    for (let i = 0; i < 30; i++) rig.tick(0.01);
    expect(rig.events).toEqual([]);
    expect(rig.joints[0].currentPosition).toBe(0);
    expect(rig.rail.currentPosition).toBe(0);
    finish();
    await loader.ensure('external-axis', 'component:ExternalAxis');
    rig.run();
    expect(rig.path.PathIsFinished).toBe(true);
    expect(rig.rail.currentPosition).toBe(1500);
  } finally { finish(); clearDeferredComponentHandler(handler); rig.path.dispose(); resetExternalAxisLinks(); }
});

it.each(['failed', 'active'])('a %s feature without a usable link refuses instead of waiting forever', async state => {
  const { buildRig, externalAxisRobotRef, SIX, RAIL } = await import('./helpers/external-axis-rig');
  const { setDeferredComponentHandler, clearDeferredComponentHandler } = await import('../src/core/engine/rv-component-types');
  const { registerExternalAxisLink, resetExternalAxisLinks } = await import('../src/core/engine/rv-external-axis-registry');
  const { solveRobotToWorldPose } = await import('../src/core/engine/rv-ik-authoring');
  const rig = buildRig(SIX(), RAIL, [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 1500 }], false);
  rig.railNode.userData.realvirtual.ExternalAxis = { Robot: externalAxisRobotRef(rig) };
  const handler = { anyDeferred: () => false, isDeferred: () => false, defer: () => {}, activationState: () => state };
  setDeferredComponentHandler(handler);
  if (state === 'active') registerExternalAxisLink({ robot: rig.path.robot!, drive: rig.rail, unusable: 'drive-not-linear' });
  try {
    const ownSeq = rig.path.runSeq + 1;
    rig.path.startPath();
    const reason = state === 'failed' ? 'external-axis-load-failed' : 'drive-not-linear';
    expect(rig.events).toEqual([{
      type: 'cancelled', runSeq: ownSeq, index: undefined, reason: expect.stringContaining(reason),
    }]);
    expect(rig.path.runSeq).toBe(ownSeq);
    expect(rig.path.PathIsActive).toBe(false);
    expect(rig.path.PathIsFinished).toBe(false);

    // Exercise the real command waiter with a minimal event host. No viewer or elapsed-time threshold is needed.
    const { runPath } = await import('../src/plugins/mcp-bridge/rv-mcp-robot-run');
    const { EventEmitter } = await import('../src/core/rv-events');
    const bus = new EventEmitter();
    vi.useFakeTimers();
    try {
      const completed = vi.fn();
      const pending = runPath({ on: bus.on.bind(bus) } as never, rig.path);
      void pending.then(completed);
      await vi.advanceTimersByTimeAsync(0);
      expect(completed).toHaveBeenCalledTimes(1);
      expect(await pending).toMatchObject({ finished: false, error: 'stopped', reason: expect.stringContaining(reason) });
      expect(vi.getTimerCount()).toBe(0);
      expect(rig.events).toHaveLength(2);
      expect(rig.events[1]).toMatchObject({ type: 'cancelled', runSeq: ownSeq + 1, reason: expect.stringContaining(reason) });
    } finally { vi.useRealTimers(); }
    for (let i = 0; i < 30; i++) rig.tick(0.01);
    expect(rig.path.PathIsActive).toBe(false);
    expect(rig.joints[0].currentPosition).toBe(0);
    const result = solveRobotToWorldPose(rig.path.robot!, rig.robotNode.matrixWorld, null);
    expect(result.reachable).toBe(false);
    expect(result.refusal).toContain(state === 'failed' ? 'external-axis-load-failed' : 'drive-not-linear');
  } finally { clearDeferredComponentHandler(handler); rig.path.dispose(); resetExternalAxisLinks(); }
});

it('a waiting path scans the scene only once, and notices removal of the declaration', async () => {
  const { buildRig, externalAxisRobotRef, SIX, RAIL } = await import('./helpers/external-axis-rig');
  const { setDeferredComponentHandler, clearDeferredComponentHandler } = await import('../src/core/engine/rv-component-types');
  const rig = buildRig(SIX(), RAIL, [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 1500 }], false);
  rig.railNode.userData.realvirtual.ExternalAxis = { Robot: externalAxisRobotRef(rig) };
  const handler = { anyDeferred: () => true, isDeferred: () => true, defer: () => {}, activationState: () => 'loading' };
  setDeferredComponentHandler(handler);
  const scan = vi.spyOn(rig.railNode, 'traverse');
  try {
    rig.path.startPath();
    const initial = scan.mock.calls.length;
    expect(initial).toBe(1);
    for (let i = 0; i < 30; i++) rig.tick(0.01);
    expect(scan.mock.calls.length).toBe(initial);
    delete rig.railNode.userData.realvirtual.ExternalAxis;
    rig.tick(0.01);
    expect(rig.path.PathIsActive).toBe(true);
  } finally { scan.mockRestore(); clearDeferredComponentHandler(handler); rig.path.dispose(); }
});

it('FeatureLoader exposes a rejected activation as failed to the synchronous component gate', async () => {
  const loader = new FeatureLoader({} as never);
  loader.define({ id: 'external-axis', label: 'External axis', origin: 'core', activation: ['component:ExternalAxis'],
    load: async () => { throw new Error('rail chunk unavailable'); } });
  const handler = loader.deferredComponentHandler();
  await expect(loader.ensure('external-axis', 'component:ExternalAxis')).rejects.toThrow('rail chunk unavailable');
  expect(handler.activationState!('ExternalAxis')).toBe('failed');
  expect(handler.isActivating!('ExternalAxis')).toBe(false);
});
