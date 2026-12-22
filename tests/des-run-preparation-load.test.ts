// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { Group, Mesh, BoxGeometry, MeshStandardMaterial, Object3D } from 'three';
import { createTestViewer } from './helpers/create-test-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { registerComponent } from '../src/core/engine/rv-component-registry';
import { createSignalWriter } from '../src/core/engine/rv-signal-store';
import { getMaterialFlow } from '../src/core/material-flow/registry';
import { registerDesFeature } from '../src/features/des.register';
import { DESWorkspacePlugin } from '../src/plugins/des/des-workspace-plugin';
import { DESRunner } from '../src/plugins/des/des-runner';
import Source from '../src/behaviors/Source';

void Source;
afterEach(() => { vi.restoreAllMocks(); });

it('loads a cold model in the active DES workspace through the real viewer prescan before its first MU', async () => {
  const handle = await createTestViewer('webgl');
  const { viewer } = handle;
  viewer.setSimulationPaused('preparation-load-test', true);
  const log: string[] = [];
  let enter!: () => void, finish!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const loading = new Promise<void>(resolve => { finish = resolve; });
  try {
    registerDesFeature(viewer);
    viewer.modes.register({ id: 'des', label: 'DES' });
    viewer.use(new DESWorkspacePlugin(), 'core');
    const initial = new Group(); initial.name = 'Initial';
    initial.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()));
    await viewer.loadModel('initial-without-source.glb', { data: await objectToGlb(initial) });
    expect(await viewer.modes.setModeAsync('des')).toBe(true);
    expect(viewer.simulationKernel?.mode).toBe('des');

    const type = 'RunPreparationLoadProbe';
    const componentBuilt = vi.fn();
    let observedFirst = false;
    viewer.features.define({
      id: 'run-preparation-load-probe', label: 'Run preparation probe', origin: 'core',
      activation: [`component:${type}`],
      load: async () => ({ activate(host) {
        registerComponent({ type, schema: {}, create: node => {
          componentBuilt();
          return { node } as never;
        } });
        host.use({ id: 'run-preparation-load-probe', init(_viewer, context) {
          context!.registerRunPreparation('load-probe', {
            preload: () => { enter(); return loading; },
            prepare(run) {
              log.push('prepare');
              run.events.registerEventParticipant('load-probe', 20, {
                readSet: () => ['load-produced'], dueTime: () => null,
                settle(_time, image) { if (image.get('load-produced') === 1) observedFirst = true; return false; },
              });
              run.events.wake('load-probe');
              run.resetState(() => { log.push('reset'); observedFirst = false; });
              run.neutralizeFeedback(() => { log.push('neutral'); });
              run.replayInputs(() => { log.push('replay'); });
            },
          });
        } }, 'core');
      } }),
    });
    const definition = getMaterialFlow('Source')!;
    const setup = definition.setup!, generate = definition.des!.onGenerate!;
    vi.spyOn(definition, 'setup').mockImplementation(self => {
      // Source.setup is also used by continuous discovery; only the DES start
      // runs after the preparation phases and is part of this protocol.
      if (log.includes('replay')) log.push('material');
      setup(self);
    });
    vi.spyOn(definition.des!, 'onGenerate').mockImplementation(self => {
      const store = viewer.signalStore!;
      if (!store.getType('load-produced')) store.register('load-produced', 'Probe/Produced', 0, 'PLCInputInt');
      generate(self);
      createSignalWriter(store, 'load-source-probe', 'component').set('load-produced', Number(self.local.generated));
    });
    const createMU = DESRunner.prototype.createMU;
    const created = vi.spyOn(DESRunner.prototype, 'createMU').mockImplementation(function (this: DESRunner, id) {
      log.push('spawn');
      return createMU.call(this, id);
    });
    const root = new Group(); root.name = 'ColdModel';
    const source = new Object3D(); source.name = 'Source';
    source.userData.realvirtual = { Source: { Interval: 1, LimitNumber: true, MaxNumberMUs: 1 }, [type]: {} };
    root.add(source);
    const body = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    body.name = 'Body'; root.add(body);
    const bytes = await objectToGlb(root);
    // No test-installed rebind or manual ensure: loadModel owns both prescan and start.
    const modelLoad = viewer.loadModel('cold-preparation.glb', { data: bytes });
    await entered;
    expect(componentBuilt).not.toHaveBeenCalled();
    expect(created).not.toHaveBeenCalled(); expect(log).toEqual([]);
    finish(); await modelLoad;
    expect(componentBuilt).toHaveBeenCalledOnce();
    expect(log).toEqual(['prepare', 'reset', 'neutral', 'replay', 'material', 'spawn']);
    expect(created).toHaveBeenCalledOnce();
    const kernel = viewer.simulationKernel!;
    expect(kernel.mode).toBe('des');
    kernel.tick(0.01);
    expect(observedFirst).toBe(true);
    expect(kernel.activeExecutor.simEvents?.incompleteRunOwners).toEqual([]);
  } finally { finish(); handle.dispose(); }
}, 60_000);
