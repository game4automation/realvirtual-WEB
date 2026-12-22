// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2319 §9.6 — SimulationReset schema, survival and references.
 *
 *  - the schema declares both slots with their PLC type and the two times with
 *    unit, default and lower bound (component-model 3, inspector-editors 4/9);
 *  - a bare string on a slot is refused (component-model 4);
 *  - the node survives the bake without geometry and is never picked (bake-picking 5/6);
 *  - a Unity path reference migrates in memory, a web save writes addresses only
 *    and reloads to the same target (node-identity 1, 2).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import {
  applySchema, getCapabilities, getFieldDescriptor, getRegisteredFactories, getSignalSlotFields, loadSchemaFromSpec,
} from '../src/core/engine/rv-component-registry';
import { RVSimulationReset } from '../src/core/engine/rv-simulation-reset';
import { disposeComponentsInSubtree, loadGLB, type LoadResult } from '../src/core/engine/rv-scene-loader';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { categoryOf } from '../src/core/engine/rv-component-category';
import { listComponentTypes } from '../src/core/engine/rv-component-schema-info';
import { getFieldUnit } from '../src/core/hmi/rv-inspector-helpers';
import { bareStringReferenceRefusal } from '../src/core/hmi/rv-reference-field';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { defineSimulationResetFeature, SIMULATION_RESET_FEATURE } from '../src/features/simulation-reset.register';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { DONE, REQUEST, resetFixtureGlb } from './helpers/simulation-reset-fixture';

const loads: LoadResult[] = [];
afterEach(() => {
  for (const result of loads.splice(0)) disposeComponentsInSubtree(result.registry, result.root);
});

function resetIn(result: Pick<LoadResult, 'root' | 'registry'>): RVSimulationReset {
  const node = result.root.getObjectByName('Reset');
  expect(node, 'the SimulationReset node survives the bake without geometry').toBeTruthy();
  const path = result.registry.getPathForNode(node!)!;
  const entry = result.registry.getComponentsAt(path)?.find(([type]) => type === 'SimulationReset');
  expect(entry).toBeDefined();
  return entry![1] as RVSimulationReset;
}

/** A loader whose activation is real but whose body has no viewer to install into. */
function loaderFeatures(): FeatureLoader {
  const viewer = { getPlugin: () => ({}), use: () => {} };
  const features = new FeatureLoader(viewer as never);
  defineSimulationResetFeature(features);
  return features;
}

describe('SimulationReset schema (component-model 1–4, inspector-editors 4/9)', () => {
  it('declares a PLCOutputBool control slot and a PLCInputBool feedback slot', () => {
    expect(getSignalSlotFields('SimulationReset')).toEqual([
      { field: 'SignalReset', signal: 'PLCOutputBool', direction: 'plcOutput' },
      { field: 'SignalResetDone', signal: 'PLCInputBool', direction: 'plcInput' },
    ]);
    expect(getRegisteredFactories().get('SimulationReset')?.schema).toBe(RVSimulationReset.schema);
  });

  it('declares both times in seconds with default and lower bound', () => {
    expect(getFieldUnit('SimulationReset', 'MinInterval')).toBe('s');
    expect(getFieldUnit('SimulationReset', 'DonePulseTime')).toBe('s');
    expect(getFieldDescriptor('SimulationReset', 'MinInterval')).toMatchObject({ type: 'number', default: 1, min: 0 });
    expect(getFieldDescriptor('SimulationReset', 'DonePulseTime')).toMatchObject({ type: 'number', default: 0.2, min: 0.01 });
    const schema = loadSchemaFromSpec('SimulationReset');
    expect(Object.keys(schema).sort()).toEqual(['DonePulseTime', 'MinInterval', 'SignalReset', 'SignalResetDone']);
  });

  it('refuses a bare path string on either slot (component-model 4)', () => {
    expect(bareStringReferenceRefusal('SimulationReset', 'SignalReset', 'Signals/ResetRequest')).not.toBeNull();
    expect(bareStringReferenceRefusal('SimulationReset', 'SignalResetDone', 'Signals/ResetDone')).not.toBeNull();
  });

  it('missing fields keep their defaults; non-finite and out-of-range values fall back or clamp', () => {
    const c = new RVSimulationReset(new Object3D());
    applySchema(c as unknown as Record<string, unknown>, RVSimulationReset.schema, {});
    expect([c.SignalReset, c.SignalResetDone, c.minInterval, c.donePulseTime]).toEqual([null, null, 1, 0.2]);
    Object.assign(c, { MinInterval: -3, DonePulseTime: 0 });
    expect([c.minInterval, c.donePulseTime]).toEqual([0, 0.01]);
    Object.assign(c, { MinInterval: NaN, DonePulseTime: Infinity });
    expect([c.minInterval, c.donePulseTime]).toEqual([1, 0.2]);
  });

  it('claims its node without geometry, picking or a chunk boundary; authorable in the logic category', () => {
    expect(getCapabilities('SimulationReset')).toMatchObject({
      authorable: true, claimsNode: true, pick: 'none', bake: 'merge',
      ui: { category: 'logic' },
    });
    expect(categoryOf('SimulationReset').category).toBe('logic');
    expect(listComponentTypes().find((t) => t.type === 'SimulationReset')).toMatchObject({ authorable: true });
  });
});

describe('SimulationReset load, bake and save (bake-picking 5/6, node-identity 1/2)', () => {
  it('a Unity path reference migrates on load; the node survives the bake', async () => {
    const bytes = await resetFixtureGlb();
    const before = new Uint8Array(bytes).slice();
    const features = loaderFeatures();
    const result = await loadBakedGLB('reset-unity.glb', new Scene(), { data: bytes, features });
    loads.push(result);
    expect(features.isActive(SIMULATION_RESET_FEATURE)).toBe(true);
    const c = resetIn(result);
    const request = result.root.getObjectByName(REQUEST)!;
    const done = result.root.getObjectByName(DONE)!;
    expect(c.resetAddress).toBe(result.registry.getPathForNode(request));
    expect(c.doneAddress).toBe(result.registry.getPathForNode(done));
    expect(result.registry.readStoredRef(c.node, c.node.userData.realvirtual.SimulationReset.SignalReset)).toMatchObject({
      status: 'resolved', via: 'migrated', address: `#${identityIdOf(request)}`,
    });
    expect(new Uint8Array(bytes)).toEqual(before); // loading never writes (node-identity 2)
  });

  it('a web save writes addresses only and the reload resolves both slots', async () => {
    const features = loaderFeatures();
    const result = await loadGLB('reset-editor.glb', new Scene(), {
      data: await resetFixtureGlb({ extras: { MinInterval: 2, DonePulseTime: 0.5 } }), preserveHierarchy: true, features,
    });
    loads.push(result);
    const requestId = identityIdOf(result.root.getObjectByName(REQUEST)!);
    const doneId = identityIdOf(result.root.getObjectByName(DONE)!);
    const saved = await exportAssetGlb(result.root, undefined, undefined, undefined, { registry: result.registry });
    const parsed = await new GLTFLoader().parseAsync(saved, '');
    const written = parsed.scene.getObjectByName('Reset')!.userData.realvirtual.SimulationReset;
    expect(written.SignalReset).toEqual({
      type: 'ComponentReference', address: `#${requestId}`, componentType: 'realvirtual.PLCOutputBool', componentIndex: 0,
    });
    expect(written.SignalResetDone).toEqual({
      type: 'ComponentReference', address: `#${doneId}`, componentType: 'realvirtual.PLCInputBool', componentIndex: 0,
    });
    expect(JSON.stringify(written)).not.toContain('"path"');
    const reloaded = await loadBakedGLB('reset-web.glb', new Scene(), { data: saved, features });
    loads.push(reloaded);
    const c = resetIn(reloaded);
    expect([c.minInterval, c.donePulseTime]).toEqual([2, 0.5]);
    expect(c.resetAddress).not.toBeNull();
    expect(c.doneAddress).not.toBeNull();
  });

  it('a slot bound to the wrong PLC type stays unwired, never guessed', async () => {
    const features = loaderFeatures();
    const result = await loadBakedGLB('reset-wrong-type.glb', new Scene(), {
      data: await resetFixtureGlb({ extras: { SignalReset: {
        type: 'ComponentReference', path: `Signals/${DONE}`, componentType: 'realvirtual.PLCInputBool', componentIndex: 0,
      } } }),
      features,
    });
    loads.push(result);
    const c = resetIn(result);
    expect(c.resetAddress).toBeNull();
    expect(c.resetActive).toBe(false);
  });
});
