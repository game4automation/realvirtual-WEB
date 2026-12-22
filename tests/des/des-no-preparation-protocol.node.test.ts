// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Object3D, Scene } from 'three';
import { ContinuousRunner } from '../../src/core/material-flow/continuous-runner';
import { SimulationKernel } from '../../src/core/material-flow/simulation-kernel';
import { SimulationRuntime } from '../../src/core/engine/rv-simulation-runtime';
import { runnerFixture } from './runner-fixture';
import { DESManager } from '../../src/plugins/des/rv-des-manager';
import { SettleController } from '../../src/plugins/des/rv-des-settle';
import { SignalStore } from '../../src/core/engine/rv-signal-store';

// This harness also runs unchanged in an origin/main checkout with its own dependencies. It
// never bypasses a current implementation method to manufacture a reference.
const fixturePath = resolve(__dirname, 'fixtures/no-preparation-origin-main.json');
const reference = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
  source: string; privateSource: string; derivation: string; protocols: Record<string, string[]>;
};
const captured: Record<string, string[]> = {};
const capturePath = process.env.RV_PREPARATION_CAPTURE;
const kernels: SimulationKernel[] = [];
afterEach(() => { kernels.splice(0).forEach(kernel => kernel.dispose()); vi.restoreAllMocks(); });
afterAll(() => {
  if (capturePath) writeFileSync(capturePath, JSON.stringify({ ...reference, protocols: captured }, null, 2) + '\n');
});

function world() {
  const scene = new Scene(); scene.name = 'Protocol';
  const source = new Object3D(); source.name = 'Source';
  source.userData.realvirtual = { Source: { Interval: 1, LimitNumber: true, MaxNumberMUs: 1 } };
  scene.add(source);
  const f = runnerFixture(scene), log: string[] = [];
  const continuous = new ContinuousRunner({ update() {}, reset() {} }, { tick() {} });
  const topology = { root: scene, host: f.host };
  const makeKernel = () => {
    const next = new SimulationKernel({ continuousRunner: continuous, topology, desRunnerFactory: () => f.runner,
      onModeChanged: mode => { log.push(`mode:${mode}`); } });
    next.onDesLifecycle(event => { log.push(`lifecycle:${event.type}:${next.mode}`); });
    kernels.push(next);
    return next;
  };
  let kernel = makeKernel();
  for (const target of [f.runner, continuous]) {
    for (const name of ['start', 'clearMUs', 'suspend', 'reset'] as const) {
      const original = target[name].bind(target) as (...args: unknown[]) => void;
      vi.spyOn(target, name).mockImplementation((...args: unknown[]) => { log.push(`${target.mode}:${name}`); original(...args); });
    }
  }
  const rebind = f.runner.rebindScene.bind(f.runner);
  vi.spyOn(f.runner, 'rebindScene').mockImplementation(() => { log.push('des:rebindScene'); rebind(); });
  const definition = f.runner.liveInstances[0].def, setup = definition.setup!;
  vi.spyOn(definition, 'setup').mockImplementation(self => { log.push('material'); setup(self); });
  const create = f.runner.createMU.bind(f.runner);
  vi.spyOn(f.runner, 'createMU').mockImplementation(id => { log.push('spawn'); return create(id); });
  return { ...f, log, get kernel() { return kernel; }, replace() { kernel = makeKernel(); log.push('model:replace'); } };
}

function compare(name: string, log: string[]) {
  captured[name] = [...log];
  if (!capturePath) expect(log).toEqual(reference.protocols[name]);
}

it('origin/main unprepared throwing dueTime registration protocol', () => {
  const log: string[] = [], manager = new DESManager(), store = new SignalStore();
  const settle = new SettleController(manager, store);
  const participant = {
    readSet: () => { log.push('readSet'); return []; },
    dueTime: () => { log.push('dueTime'); throw new Error('due failure'); },
    settle: () => false,
  };
  try {
    try { settle.registerEventParticipant('throwing', 1, participant); }
    catch (error) { log.push(`error:${(error as Error).message}`); }
    log.push(`image:${JSON.stringify([...settle.run.image.keys()])}`);
    log.push(`batches:${JSON.stringify([...settle.run.batches.keys()])}`);
    log.push(`dues:${JSON.stringify([...settle.run.dues.keys()])}`);
    log.push(`dirty:${JSON.stringify(settle.run.dirty)}`);
    log.push(`queue:${manager.getEventQueueSnapshot().length}`);
    try { settle.registerEventParticipant('throwing', 1, participant); }
    catch (error) { log.push(`retry:${(error as Error).message}`); }
    // Claude captures the missing fixture value by running this on origin/main.
    compare('settle:register:dueTime-throws', log);
  } finally { settle.dispose(); }
});

it.each(['start', 'reset', 'rebind', 'to-continuous', 'from-continuous'] as const)
  ('origin/main synchronous protocol: %s', path => {
    const w = world();
    if (path !== 'start') w.kernel.setMode('des');
    if (path === 'from-continuous') w.kernel.setMode('continuous');
    w.log.length = 0;
    const result = path === 'reset' ? w.kernel.reset() : path === 'rebind' ? w.kernel.rebindScene()
      : w.kernel.setMode(path === 'to-continuous' ? 'continuous' : 'des');
    expect(result).toBeUndefined();
    compare(path, w.log);
  });

it.each(['setMode', 'setModeAsync'] as const)('origin/main warm runtime protocol: %s', async method => {
  const w = world();
  const runtime = new SimulationRuntime({ getKernel: () => w.kernel, getLoop: () => { throw new Error('unused'); }, emit() {} });
  for (const mode of ['discrete', 'continuous'] as const) {
    w.log.length = 0;
    const result = runtime[method](mode);
    w.log.push(`return:${result instanceof Promise ? 'promise' : 'undefined'}`);
    if (result instanceof Promise) w.log.push(`resolved:${await result}`);
    compare(`${method}:${mode}`, w.log);
  }
});

it.each(['setMode', 'setModeAsync'].flatMap(method => [false, true].flatMap(replace =>
  [false, true].map(direct => [method, replace, direct] as const))))
  ('origin/main feature-only runtime protocol: %s, replacement=%s, direct=%s', async (method, replace, direct) => {
    const w = world();
    w.kernel.registerDesRunnerFactory(null);
    let finish!: () => void, ensured!: Promise<void>;
    const loading = new Promise<void>(resolve => { finish = resolve; });
    const runtime = new SimulationRuntime({
      getKernel: () => w.kernel, getLoop: () => { throw new Error('unused'); }, emit() {},
      ensureDiscrete: () => {
        w.log.push('feature:begin');
        ensured = loading.then(() => { w.kernel.registerDesRunnerFactory(() => w.runner); w.log.push('feature:ready'); });
        return ensured;
      },
    });
    const result = method === 'setMode' ? runtime.setMode('discrete') : runtime.setModeAsync('discrete');
    w.log.push(`return:${result instanceof Promise ? 'promise' : 'undefined'}`);
    if (replace) w.replace();
    if (direct) { w.kernel.setMode('continuous'); w.log.push('kernel:continuous'); }
    finish(); await ensured;
    if (result instanceof Promise) w.log.push(`resolved:${await result}`);
    expect(w.kernel.mode).toBe('des');
    compare(`${method}:feature:${replace ? 'replace' : 'same'}${direct ? ':kernel-continuous' : ''}`, w.log);
  });
