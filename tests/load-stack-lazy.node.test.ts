// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Object3D } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import type { PluginContext } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';
import { defineLoadStackFeature, LOAD_STACK_FEATURE } from '../src/features/load-stack.register';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { applySchema, getCapabilities, getSchemaDefaults, getStructItemFields } from '../src/core/engine/rv-component-registry';
import { describeComponentType } from '../src/core/engine/rv-component-schema-info';
import { eagerGraphPaths, resolveSpec, staticSpecifiers } from './helpers/static-import-graph';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
afterEach(clearAllProblems);
function host(withData: boolean, dataReady: () => Promise<void> = async () => {}) {
  const plugins = new Map<string, RVViewerPlugin>();
  const order: string[] = [];
  const context = {
    muData: null, events: new EventEmitter<ViewerEvents>(), simulationMode: 'continuous',
    whenSceneReady: async () => {}, overlay: { markDirty: vi.fn() },
  } as unknown as PluginContext;
  const data = { active: true, onChange: vi.fn(() => () => {}) };
  const viewer = {
    getPlugin: (id: string) => plugins.get(id),
    use: vi.fn((plugin: RVViewerPlugin) => {
      order.push('load-stack'); plugins.set(plugin.id, plugin); plugin.init?.(viewer as unknown as RVViewer, context);
    }),
    features: null as unknown as FeatureLoader,
  };
  viewer.features = new FeatureLoader(viewer as unknown as RVViewer);
  if (withData) viewer.features.define({
    id: 'mu-data', label: 'MU data test dependency', origin: 'core', activation: ['component:MUData'],
    load: async () => ({ async activate() { await dataReady(); order.push('mu-data'); Object.assign(context, { muData: data }); } }),
  });
  defineLoadStackFeature(viewer.features);
  return { viewer, plugins, order, context, data };
}

describe('LoadStack lazy feature (plan-2477 9.4)', () => {
  it('keeps MU data plugin bodies outside the LoadStack inspector graphs (plugins rule 2)', () => {
    for (const file of ['rv-load-stack-clone-section.tsx', 'rv-load-stack-summary.tsx']) {
      const entry = resolve(ROOT, 'src/core/hmi', file);
      expect(readFileSync(entry, 'utf8'), file).not.toMatch(/from\s+['"][^'"]*features\/mu-data\.body['"]/);
      expect(eagerGraphPaths(entry).some(path => path.endsWith('/features/mu-data.body.ts')), file).toBe(false);
    }
  });

  it('offers authoring before activation and stays declared for models without LoadStack', async () => {
    const features = new FeatureLoader(null);
    defineLoadStackFeature(features);
    expect(describeComponentType('LoadStack', null, features)).toMatchObject({ authorable: true, feature: 'load-stack' });
    await features.ensureForComponentTypes(['Drive', 'MU']);
    expect(features.statuses()).toMatchObject([{
      id: LOAD_STACK_FEATURE, origin: 'core', state: 'declared', activation: ['component:LoadStack'],
    }]);
    expect(eagerGraphPaths(resolveSpec(resolve(ROOT, 'package.json'), './src/core/rv-viewer')!))
      .toContain(resolve(ROOT, 'src/features/load-stack.register.ts').replace(/\\/g, '/'));
  });

  it('keeps component, layout, body and drawing outside every startup graph', () => {
    for (const entry of ['./src/main', './src/core/rv-viewer', './src/embed/rv-embed-viewer']) {
      const graph = eagerGraphPaths(resolveSpec(resolve(ROOT, 'package.json'), entry)!);
      expect(graph.filter(path => /(?:load-stack\.body|rv-load-stack(?:-layout|-view|-pick-hull|-source-visibility)?)\.ts$/.test(path)), entry).toEqual([]);
      if (entry === './src/main') expect(graph.some(path => path.endsWith('/rv-struct-list-field-descriptors.tsx'))).toBe(true);
      expect(graph.some(path => path.endsWith('/rv-struct-list-field-renderer.tsx')), entry).toBe(false);
      expect(graph.some(path => path.endsWith('/rv-hex-color-editor.tsx')), entry).toBe(false);
      expect(graph.some(path => path.endsWith('/rv-load-stack-summary.tsx')), entry).toBe(false);
      expect(graph.some(path => path.endsWith('/rv-load-stack-clone-section.tsx')), entry).toBe(false);
    }
    const bodyGraph = eagerGraphPaths(resolve(ROOT, 'src/features/load-stack.body.ts'));
    expect(bodyGraph.filter(path => path.includes('/src/core/hmi/') &&
      staticSpecifiers(readFileSync(path, 'utf8')).some(spec => /^(?:react(?:\/|$)|@mui\/)/.test(spec)))).toEqual([]);
    expect(bodyGraph.some(path => path.endsWith('/rv-struct-list-field-renderer.tsx'))).toBe(false);
    expect(bodyGraph.some(path => path.endsWith('/rv-load-stack-summary.tsx'))).toBe(false);
    expect(bodyGraph.some(path => path.endsWith('/rv-load-stack-clone-section.tsx'))).toBe(false);
    expect(readFileSync(resolve(ROOT, 'src/features/load-stack.body.ts'), 'utf8')).not.toContain('fieldRendererRegistry');
    const stub = readFileSync(resolve(ROOT, 'src/features/load-stack.register.ts'), 'utf8');
    expect(stub).toContain("load: () => import('./load-stack.body')");
    expect(stub).not.toMatch(/^import (?!type\b)/m);
    expect(readFileSync(resolve(ROOT, 'src/core/engine/rv-lazy-core-components.ts'), 'utf8'))
      .toContain("LoadStack: () => import('./rv-load-stack')");
  });

  it('awaits MU data before installing the runtime and activates only once', async () => {
    let release!: () => void;
    let started!: () => void;
    const dependencyStarted = new Promise<void>(resolve => { started = resolve; });
    const dependencyReady = new Promise<void>(resolve => { release = resolve; });
    const { viewer, order, plugins } = host(true, () => { started(); return dependencyReady; });
    try {
      const activation = viewer.features.ensureForComponentTypes(['LoadStack']);
      await dependencyStarted;
      expect(viewer.use).not.toHaveBeenCalled();
      expect(order).toEqual([]);
      release();
      await activation;
      await viewer.features.ensureForComponentTypes(['LoadStack']);
      expect(order).toEqual(['mu-data', 'load-stack']);
      expect(viewer.use).toHaveBeenCalledTimes(1);
      expect(getCapabilities('LoadStack')).toMatchObject({ authorable: true, needsOwnNode: true, ownsMaterial: true, bake: 'merge' });
      expect(getProblems().filter(p => p.code === 'load-stack-needs-mu-data')).toEqual([]);
    } finally { for (const plugin of plugins.values()) plugin.dispose?.(); }
  });

  it('reports a missing dependency once and clears its problem on teardown or recovery', async () => {
    const { viewer, plugins, context, data } = host(false);
    await viewer.features.ensureForComponentTypes(['LoadStack']);
    const plugin = plugins.get('load-stack-runtime')!;
    try {
      plugin.onModelLoaded?.({} as never, viewer as unknown as RVViewer);
      expect(getProblems().filter(p => p.code === 'load-stack-needs-mu-data')).toHaveLength(1);
      plugin.onDeactivate?.(viewer as unknown as RVViewer);
      expect(getProblems().filter(p => p.code === 'load-stack-needs-mu-data')).toEqual([]);
      plugin.onActivate?.(viewer as unknown as RVViewer);
      expect(getProblems().filter(p => p.code === 'load-stack-needs-mu-data')).toHaveLength(1);
      Object.assign(context, { muData: data });
      plugin.onActivate?.(viewer as unknown as RVViewer);
      expect(getProblems().filter(p => p.code === 'load-stack-needs-mu-data')).toEqual([]);
    } finally { plugin.dispose?.(); }
    plugin.dispose?.();
    expect(getProblems().filter(p => p.code === 'load-stack-needs-mu-data')).toEqual([]);
  });

  it('loads schema defaults, node reference semantics and the derived readout without shared mutable values', async () => {
    const { RVLoadStack } = await import('../src/core/engine/rv-load-stack');
    const a = new RVLoadStack(new Object3D());
    const b = new RVLoadStack(new Object3D());
    expect(getSchemaDefaults('LoadStack')).toMatchObject({
      CountPath: 'qty', ItemsPath: 'items', KeyPath: 'sku', Rows: 2, Columns: 4,
      Gap: 5, LayerGap: 0, MaxCount: 24, CartonMesh: null, Offset: { x: 0, y: 144, z: 0 },
    });
    expect(a.CartonSize.toArray()).toEqual([400, 300, 250]);
    a.Offset.toArray().forEach((value, axis) => expect(value).toBeCloseTo([0, 144, 0][axis], 6));
    a.CartonSize.x = 900; a.Colors[0].Key = 'changed';
    expect(b.CartonSize.x).toBe(400); expect(b.Colors[0].Key).toBe('A');
    expect(RVLoadStack.schema.CartonMesh).toMatchObject({ type: 'componentRef', refTarget: 'node', default: null });
    expect(RVLoadStack.schema.CartonSize).toMatchObject({ type: 'vector3', min: 10, max: 2000 });
    expect(RVLoadStack.schema.Offset).toMatchObject({ type: 'vector3', unityCoords: true, min: -5000, max: 5000 });
    expect(RVLoadStack.schema.Capacity).toMatchObject({ type: 'number', readonly: true });
    expect(getStructItemFields('LoadStack', 'Colors')).toMatchObject({ Key: { type: 'string' }, Color: { type: 'string' } });
    applySchema(a as unknown as Record<string, unknown>, RVLoadStack.schema, { MaxCount: 17, Capacity: 999, Offset: { x: 10, y: 20, z: 30 } });
    expect(a.getLiveState()).toEqual({ Capacity: 17 });
    expect(a.Offset.toArray()).toEqual([-10, 20, 30]);
    a.dispose(); b.dispose();
  });
});
