// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { modelEditEpoch } from '../src/core/engine/rv-model-edit-epoch';
import { RvDocument } from '../src/core/ops/rv-document';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { PluginContextImpl } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureTestFaultCommandsRegistered, TEST_FAULT_COMMAND_IDS } from '../src/core/testing/test-fault-commands';
import { registerTestFaultExtension } from '../src/core/testing/test-fault-command-impl';
import { testScopeOf } from '../src/core/testing/rv-test-scope';
import { ensureTestScopeCommandsRegistered, TEST_SCOPE_COMMAND_IDS } from '../src/core/testing/test-scope-command-descriptors';
import { activeTestFaultNames, testFaultTable } from '../src/core/testing/test-fault-state';
import { constantOverlay } from './helpers/signal-overlay-fixture';
import { abortVariants, proveBounded, FAULT_PROOFS } from './helpers/bounded-command-proof';

afterEach(() => vi.useRealTimers());

it.each(abortVariants(FAULT_PROOFS))('$id settles (aborted before dispatch: $before)', async ({ id, before }) => {
  vi.useFakeTimers();
  const h = await setup();
  const token = h.scope.begin('bounded fault');
  try {
    if (id === 'test.fault.clear') expect(await h.set('A', token)).toMatchObject({ ok: true });
    await proveBounded(h.registry, h.viewer, id, { target: 'A', type: 'StuckTrue', scope: token }, before);
    if (!before) expect(h.store.isScenarioFaulted('A')).toBe(id === 'test.fault.set');
  } finally { await h.scope.end(token); }
});

async function setup() {
  const store = new SignalStore();
  store.register('A', 'A', false, 'PLCInputBool');
  store.register('B', 'B', 2, 'PLCInputFloat');
  store.register('Text', 'Text', 'text', 'PLCInputText');
  const nodes = new NodeRegistry();
  const node = new Object3D(); node.name = 'Sensor';
  nodes.registerNode('Plant/Sensor', node);
  nodes.register('Sensor', 'Plant/Sensor', { SensorOccupied: 'A' });
  const empty = new Object3D(); nodes.registerNode('Empty', empty);
  nodes.register('Sensor', 'Empty', { SensorOccupied: null });
  const events: unknown[] = [];
  const listeners = new Set<() => void>();
  const viewer = { signalStore: store, registry: nodes, drives: [], transportManager: null,
    on: (_event: string, cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
  } as unknown as RVViewer;
  viewer._pluginContext = new PluginContextImpl(viewer);
  const registry = new CommandRegistry();
  ensureTestFaultCommandsRegistered(registry);
  ensureTestFaultCommandsRegistered(registry);
  ensureTestScopeCommandsRegistered(registry);
  await registry.preload([...TEST_FAULT_COMMAND_IDS, ...TEST_SCOPE_COMMAND_IDS]);
  registry.onExecuted(event => events.push(event));
  const run = (id: string, args: unknown = {}) => registry.execute(id, args, { origin: 'mcp', viewer });
  const set = (target = 'A', scope?: string, type = 'StuckTrue', extra = {}) => run('test.fault.set', { target, type, scope, ...extra });
  const clear = (args = {}) => run('test.fault.clear', args);
  const scope = testScopeOf(viewer);
  const scenario = viewer._pluginContext.forPlugin('scenario:fault').signals!.scenarioFaults!;
  return { store, viewer, registry, run, set, clear, scope, scenario, events,
    modelClear: () => { for (const cb of listeners) cb(); } };
}

it.each(['A', 'Plant/Sensor'])('resolves %s and preserves raw values without reaching the force sink', async target => {
  const e = await setup();
  const sink = vi.fn(); e.store.setForceSink(sink);
  expect(await e.set(target)).toMatchObject({ ok: true, value: { name: 'A', type: 'StuckTrue', booked: false } });
  expect(e.store.get('A')).toBe(true);
  expect(e.store.getRaw('A')).toBe(false);
  const remote = e.store.createWriter('interface:plc', 'interface');
  remote.set('A', true); remote.set('A', false);
  expect(e.store.get('A')).toBe(true);
  await e.clear({ target });
  expect(e.store.get('A')).toBe(false);
  expect(sink).not.toHaveBeenCalled();
});

it('uses boolean constants and numeric stuckValue/defaults', async () => {
  const e = await setup();
  await e.set('B', undefined, 'StuckTrue'); expect(e.store.get('B')).toBe(1);
  await e.clear();
  await e.set('B', undefined, 'StuckFalse', { stuckValue: 9 }); expect(e.store.get('B')).toBe(9);
  await e.clear();
  await e.set('B', undefined, 'StuckFalse'); expect(e.store.get('B')).toBe(0);
  await e.set('A', undefined, 'StuckFalse'); expect(e.store.get('A')).toBe(false);
});

it.each([
  [{ target: 'missing', type: 'StuckTrue' }, 'target not resolvable'],
  [{ target: 'Empty', type: 'StuckTrue' }, 'sensor has no output signal'],
  [{ target: 'Text', type: 'StuckTrue' }, 'Text signals'],
  [{ target: 4, type: 'StuckTrue' }, 'Wrong target type'],
  [{ target: 'A', type: 4 }, 'Unknown fault type'],
  [{ target: 'A', type: 'StuckTrue', delayOnMs: -1 }, 'Negative time'],
  [{ target: 'A', type: 'StuckTrue', stuckValue: Infinity }, 'Wrong finite number type'],
  [{ target: 'A', type: 'StuckTrue', delayOffMs: '4' }, 'Wrong finite number type'],
  [{ target: 'A', type: 'StuckTrue', scope: 4 }, 'scope token does not belong'],
  [{ target: 'A', type: 'StuckTrue', scope: 'foreign' }, 'scope token does not belong'],
])('refuses invalid arguments without mutation: %j', async (args, reason) => {
  const e = await setup();
  const result = await e.run('test.fault.set', args);
  expect(result).toMatchObject({ ok: false, reason: expect.stringContaining(reason) });
  expect(e.store.getScenarioFaults().size).toBe(0);
});

it('refuses scenario conflicts and repeated test faults', async () => {
  const e = await setup();
  const overlay = constantOverlay(false); e.scenario.set('A', overlay);
  expect(await e.set()).toMatchObject({ ok: false, reason: expect.stringContaining('signal already carries an active scenario fault') });
  expect(await e.clear({ target: 'A' })).toMatchObject({ ok: false, reason: 'fault is not a test fault' });
  await e.clear(); expect(e.scenario.getAll().get('A')).toBe(overlay);
  e.scenario.clear('A'); await e.set();
  expect(await e.set()).toMatchObject({ ok: false, reason: expect.stringContaining('signal already carries an active scenario fault') });
});

it.each(['Frozen', 'Inverted', 'Delayed', 'Bouncing'])('reports unavailable for %s and ensures training only on use', async type => {
  const e = await setup();
  expect(await e.set('A', undefined, type)).toMatchObject({ ok: false, reason: expect.stringContaining('unavailable:') });
  const ensure = vi.fn(async () => {});
  Object.defineProperty(e.viewer, 'features', { value: { isDeclared: () => true, ensure }, configurable: true });
  const result = await e.set('A', undefined, type);
  expect(JSON.stringify(result)).toContain('unavailable:');
  expect(ensure).toHaveBeenCalledWith('training', 'command:test.fault.set');
  const createOverlay = vi.fn(() => constantOverlay(true));
  const off = registerTestFaultExtension(e.viewer, { createOverlay });
  await e.set('A', undefined, type);
  expect(createOverlay).toHaveBeenCalledWith(expect.objectContaining({ type }), false, 'A');
  expect(e.store.get('A')).toBe(true); off();
});

it.each(['end', 'error', 'pagehide'] as const)('reverts scoped faults in reverse order on %s and redacts tokens', async mode => {
  const e = await setup(); const token = e.scope.begin('test');
  await e.set('A', token); await e.set('B', token);
  const result = mode === 'end' ? await e.scope.end(token) : mode === 'error' ? await e.scope.abort('error') : e.scope.abortSync('pagehide');
  expect(result).toMatchObject({ reverted: ['test.fault.set B', 'test.fault.set A'], leftovers: [] });
  expect(e.store.get('A')).toBe(false); expect(e.store.get('B')).toBe(2);
  expect(JSON.stringify(e.events)).not.toContain(token);
});

it('clear settles bookings and limits scoped clears to their own faults', async () => {
  const e = await setup(); const token = e.scope.begin('test');
  await e.set('A', token); await e.set('B');
  expect(await e.clear({ scope: token })).toMatchObject({ value: { cleared: ['A'], booked: true } });
  expect(e.store.isScenarioFaulted('B')).toBe(true);
  expect(await e.scope.end(token)).toMatchObject({ leftovers: [] });
  expect(await e.clear()).toMatchObject({ value: { cleared: ['B'], booked: false } });
});

it.each(['replace', 'delete', 'force'] as const)('preserves foreign %s and reports changed ownership', async action => {
  const e = await setup(); const token = e.scope.begin('test'); await e.set('A', token);
  const foreign = constantOverlay(false);
  if (action === 'replace') e.scenario.set('A', foreign);
  if (action === 'delete') e.scenario.clear('A');
  if (action === 'force') e.store.forceSignal('A', true);
  await e.clear();
  expect(await e.scope.end(token)).toMatchObject({ leftovers: [{ reason: 'changed by another writer' }] });
  if (action === 'replace') expect(e.scenario.getAll().get('A')).toBe(foreign);
  if (action === 'force') expect(e.store.isForced('A')).toBe(true);
});

it.each(['value', 'force', 'fault'] as const)('detects reentrant %s listeners during installation', async source => {
  const e = await setup(); const token = e.scope.begin('test');
  let entered = false;
  const interfere = () => { if (entered) return; entered = true; e.store.forceSignal('A', true); };
  const off = source === 'value' ? e.store.subscribe('A', interfere) : source === 'force' ? e.store.subscribeForce(interfere) : e.store.onScenarioFaultsChanged(interfere);
  const startForce = source === 'force' ? e.store.subscribe('A', () => { if (!entered) e.store.forceSignal('A', true); }) : () => {};
  await e.set('A', token); off(); startForce();
  expect(await e.scope.end(token)).toMatchObject({ leftovers: [{ reason: 'changed by another writer' }] });
  expect(e.store.isForced('A')).toBe(true);
});

it('detects replacement during release and preserves the foreign overlay', async () => {
  const e = await setup(); const token = e.scope.begin('test'); await e.set('A', token);
  const foreign = constantOverlay(false); let entered = false;
  const off = e.store.onScenarioFaultsChanged(() => { if (entered) return; entered = true; e.scenario.set('A', foreign); });
  const result = await e.scope.end(token); off();
  expect(result.leftovers[0].reason).toContain('changed by another writer');
  expect(e.scenario.getAll().get('A')).toBe(foreign);
});

it('preserves document dirty state, history and edit epoch and declares runtime descriptors', async () => {
  const e = await setup();
  for (const id of TEST_FAULT_COMMAND_IDS) {
    const descriptor = e.registry.get(id)!;
    expect(descriptor).toMatchObject({ scope: 'none', readOnly: false, sensitiveArgs: ['scope'] });
    expect(descriptor.undoLabel).toBeUndefined(); expect(descriptor.macro).not.toBe(true);
  }
  const doc = new RvDocument({ id: 'fault-history', name: 'fault history', mode: 'scene',
    executor: { applyForward: async () => {}, applyInverse: async () => {} } });
  const previousStore = getSceneStore();
  setSceneStore(doc as never);
  try {
    const before = { dirty: doc.dirty, history: doc.captureHistory(), epoch: modelEditEpoch() };
    expect(before.dirty).toBe(false);
    for (const execute of [() => e.set(), () => e.clear()]) {
      expect(await execute()).toMatchObject({ ok: true });
      expect({ dirty: doc.dirty, history: doc.captureHistory(), epoch: modelEditEpoch() }).toEqual(before);
    }
  } finally { setSceneStore(previousStore!); }
});

it('prunes stale state after model clear and exposes active fault names', async () => {
  const e = await setup(); const token = e.scope.begin('test');
  await e.set('A', token);
  expect(activeTestFaultNames(e.store)).toEqual(['A']);
  e.modelClear();
  // Scope cleanup starts synchronously; allow its serial completion to finish.
  await Promise.resolve(); await Promise.resolve();
  expect(activeTestFaultNames(e.store)).toEqual([]);
  await e.set('B'); e.store.clear();
  expect(activeTestFaultNames(e.store)).toEqual([]);
});

it('refuses commands while the scope is closing', async () => {
  const e = await setup(); const token = e.scope.begin('test');
  let finish!: () => void;
  e.scope.book(token, { description: 'wait', stillMine: () => true,
    revert: () => new Promise<void>(resolve => { finish = resolve; }) });
  const ending = e.scope.end(token);
  expect(await e.set('A', token)).toMatchObject({ ok: false, reason: 'The test scope is closing.' });
  expect(await e.clear({ scope: token })).toMatchObject({ ok: false, reason: 'The test scope is closing.' });
  finish(); await ending;
});

it('does not acquire ownership when the store rejects installation', async () => {
  const e = await setup(); const token = e.scope.begin('test');
  const spy = vi.spyOn(e.store, 'setScenarioFault').mockImplementationOnce(() => {});
  await e.set('A', token); spy.mockRestore();
  expect(await e.scope.end(token)).toMatchObject({ leftovers: [] });
  expect(e.store.isScenarioFaulted('A')).toBe(false);
});

it('clear with target and scope settles only that booking', async () => {
  const e = await setup(); const token = e.scope.begin('test');
  await e.set('A', token); await e.set('B', token);
  expect(await e.clear({ target: 'A', scope: token })).toMatchObject({ value: { cleared: ['A'], booked: true } });
  expect(e.store.isScenarioFaulted('B')).toBe(true);
  expect(await e.scope.end(token)).toMatchObject({ leftovers: [] });
  expect(e.store.get('B')).toBe(2);
});

it('does not mutate after cancellation while training is loading', async () => {
  const e = await setup();
  let current = true;
  Object.defineProperty(e.viewer, 'features', { value: { isDeclared: () => true, ensure: async () => { current = false; } } });
  const { testFaultSet } = await import('../src/core/testing/test-fault-command-impl');
  await expect(testFaultSet.run({ viewer: e.viewer, isCurrent: () => current } as never,
    { target: 'A', type: 'Frozen' })).rejects.toThrow('aborted');
  expect(e.store.getScenarioFaults().size).toBe(0);
});

it.each([false, true])('excludes force and fault in both orders (scoped: %s)', async scoped => {
  const e = await setup();
  const token = scoped ? e.scope.begin('test') : undefined;
  expect(await e.run('signal.force', { name: 'A', value: true, scope: token })).toMatchObject({ ok: true });
  const forcedRevision = e.store.forceRevision('A');
  expect(await e.set('A', token)).toMatchObject({ ok: false, reason: 'signal is forced' });
  expect(e.store.forceRevision('A')).toBe(forcedRevision);
  expect(testFaultTable(e.store).size).toBe(0);
  await e.run('signal.unforce', { name: 'A', scope: token });
  expect(await e.set('A', token)).toMatchObject({ ok: true });
  const faultRevision = e.store.forceRevision('A');
  expect(await e.run('signal.force', { name: 'A', value: false, scope: token })).toMatchObject({ ok: false, reason: 'signal already carries a test fault' });
  expect(e.store.forceRevision('A')).toBe(faultRevision);
  expect(e.store.isForced('A')).toBe(false);
  if (token) expect(await e.scope.end(token)).toMatchObject({ leftovers: [] });
});

it('resolves exact sensor placements and exact output paths to distinct signal names', async () => {
  const e = await setup();
  for (const [placement, name] of [['One', 'FirstOutput'], ['Two', 'SecondOutput']]) {
    const path = `Plant/${placement}/Asset/Sensor`;
    const output = `Plant/${placement}/Asset/Output`;
    e.store.register(name, output, false, 'PLCInputBool');
    const node = new Object3D(); node.name = 'Sensor';
    e.viewer.registry!.registerNode(path, node);
    e.viewer.registry!.register('Sensor', path, { SensorOccupied: output });
    expect(await e.set(path)).toMatchObject({ ok: true, value: { name } });
    expect(e.store.get(name)).toBe(true);
  }
  for (const path of ['Asset/Sensor', 'Sensor']) {
    expect(await e.set(path)).toMatchObject({ ok: false, reason: expect.stringMatching(/target (not resolvable|is only a guess)/) });
  }
  const node = new Object3D();
  e.viewer.registry!.registerNode('BadOutput', node);
  e.viewer.registry!.register('Sensor', 'BadOutput', { SensorOccupied: 'Output' });
  expect(await e.set('BadOutput')).toMatchObject({ ok: false, reason: 'target not resolvable' });
  expect(e.store.isScenarioFaulted('A')).toBe(false);
});

it.each(['value', 'fault'] as const)('retains ownership after a throwing %s listener', async source => {
  const e = await setup();
  for (const scoped of [true, false]) {
    const token = scoped ? e.scope.begin('test') : undefined;
    const fail = () => { throw new Error('listener failed'); };
    const off = source === 'value' ? e.store.subscribe('A', fail) : e.store.onScenarioFaultsChanged(fail);
    expect(await e.set('A', token)).toMatchObject({ ok: false, reason: expect.stringContaining('listener failed') });
    off();
    const entry = testFaultTable(e.store).get('A')!;
    expect(entry.owned).toBe(true);
    expect(entry.stillMine()).toBe(true);
    if (token) expect(await e.scope.end(token)).toMatchObject({ leftovers: [], reverted: ['test.fault.set A'] });
    else expect(await e.clear()).toMatchObject({ value: { cleared: ['A'] } });
    expect(testFaultTable(e.store).size).toBe(0);
    expect(e.store.get('A')).toBe(false);
  }
});

it('clears a snapshot and preserves a test fault reinstalled by a release listener', async () => {
  const e = await setup();
  await e.set();
  const old = testFaultTable(e.store).get('A');
  let replacement: ReturnType<typeof e.set> | undefined;
  const off = e.store.onScenarioFaultsChanged(() => {
    if (!e.store.isScenarioFaulted('A') && !replacement) replacement = e.set();
  });
  await e.clear();
  off();
  expect(await replacement).toMatchObject({ ok: true });
  expect(testFaultTable(e.store).get('A')).not.toBe(old);
  expect(e.store.isScenarioFaulted('A')).toBe(true);
});

it.each(['scope-end', 'scenario-conflict'] as const)('reports %s during delayed training load as failure', async change => {
  const e = await setup();
  const token = e.scope.begin('test');
  let release!: () => void;
  let started!: () => void;
  const loading = new Promise<void>(resolve => { started = resolve; });
  const ensure = () => { started(); return new Promise<void>(resolve => { release = resolve; }); };
  Object.defineProperty(e.viewer, 'features', { value: { isDeclared: () => true, ensure } });
  const createOverlay = vi.fn(() => constantOverlay(true));
  const off = registerTestFaultExtension(e.viewer, { createOverlay });
  const pending = e.set('A', token, 'Frozen');
  await loading;
  if (change === 'scope-end') await e.scope.end(token);
  else e.scenario.set('A', constantOverlay(false));
  const revision = e.store.forceRevision('A');
  const overlay = e.store.getScenarioFaults().get('A');
  release();
  expect(await pending).toMatchObject({ ok: false, reason: change === 'scope-end'
    ? 'scope token does not belong to the open test scope' : 'signal already carries an active scenario fault' });
  expect(e.store.forceRevision('A')).toBe(revision);
  expect(e.store.getScenarioFaults().get('A')).toBe(overlay);
  expect(testFaultTable(e.store).size).toBe(0);
  expect(createOverlay).not.toHaveBeenCalled();
  off();
});

it('credits installation and clear to test:fault in the actual store inventory', async () => {
  const e = await setup();
  await e.set();
  expect(e.store.getWriterInventory()).toEqual([expect.objectContaining({ signal: 'A', writerId: 'test:fault', writerKind: 'plugin' })]);
  const writes = e.store.getWriterInventory()[0].writeCount;
  await e.clear();
  expect(e.store.getWriterInventory()[0].writeCount).toBe(writes + 1);
});

it('keeps an identical extension registered until both disposers release it', async () => {
  const e = await setup();
  Object.defineProperty(e.viewer, 'features', { value: { isDeclared: () => true, ensure: async () => {} } });
  const extension = { createOverlay: () => constantOverlay(true) };
  const first = registerTestFaultExtension(e.viewer, extension);
  const second = registerTestFaultExtension(e.viewer, extension);
  first(); first();
  expect(await e.set('A', undefined, 'Frozen')).toMatchObject({ ok: true });
  await e.clear(); second();
  expect(JSON.stringify(await e.set('A', undefined, 'Frozen'))).toContain('unavailable:');
});

it('lets a later scenario replace a test fault and reports the revision conflict at scope end', async () => {
  const e = await setup(); const token = e.scope.begin('replacement');
  await e.set('A', token);
  const revision = e.store.forceRevision('A');
  const scenario = constantOverlay(false);
  e.scenario.set('A', scenario);
  expect(e.store.forceRevision('A')).toBe(revision + 1);
  expect(e.store.get('A')).toBe(false);
  expect(await e.scope.end(token)).toMatchObject({ reverted: [], leftovers: [{ reason: 'changed by another writer' }] });
  expect(e.store.getScenarioFaults().get('A')).toBe(scenario);
});

it.each(['clear', 'scope-end'])('stops extension evaluation after %s', async release => {
  const e = await setup(); const token = e.scope.begin('evaluator');
  Object.defineProperty(e.viewer, 'features', { value: { isDeclared: () => true, ensure: async () => {} } });
  const transform = vi.fn(() => true);
  const overlay = { transform, nextTransition: () => 0 };
  const off = registerTestFaultExtension(e.viewer, { createOverlay: () => overlay });
  try {
    await e.set('A', token, 'Delayed');
    expect(e.store.getScenarioFaults().get('A')).not.toBe(overlay);
    if (release === 'clear') await e.clear(); else await e.scope.end(token);
    const calls = transform.mock.calls.length;
    e.store.updateScenarioFaults(1);
    expect(transform).toHaveBeenCalledTimes(calls);
    expect(e.store.get('A')).toBe(false);
  } finally { off(); if (e.scope.owns(token)) await e.scope.end(token); }
});

it('adapts a frozen extension overlay and delegates live state and methods', async () => {
  const e = await setup();
  Object.defineProperty(e.viewer, 'features', { value: { isDeclared: () => true, ensure: async () => {} } });
  let state = { deadline: 2 };
  let key = 'first';
  const original = Object.freeze({
    get state() { return state; },
    get configurationKey() { return key; },
    transform() { return this.state.deadline > 0; },
    nextTransition() { return this.state.deadline; },
    rebaseTime(from: number, to: number) { this.state.deadline += to - from; },
  });
  const off = registerTestFaultExtension(e.viewer, { createOverlay: () => original });
  try {
    expect(await e.set('A', undefined, 'Delayed')).toMatchObject({ ok: true });
    const adapter = e.store.getScenarioFaults().get('A')!;
    expect(adapter).not.toBe(original);
    expect(original).not.toHaveProperty('writer');
    expect(adapter.writer).toEqual({ writerId: 'test:fault', writerKind: 'plugin' });
    expect(adapter.state).toBe(state);
    state = { deadline: 5 }; key = 'second';
    expect(adapter.state).toBe(state);
    expect(adapter.configurationKey).toBe(key);
    adapter.rebaseTime!(1, 3);
    expect(adapter.nextTransition(0)).toBe(7);
    expect(adapter.transform(false, 0)).toBe(true);
    expect(testFaultTable(e.store).get('A')!.overlay).toBe(adapter);
    expect(await e.clear()).toMatchObject({ value: { cleared: ['A'] } });
  } finally { off(); }
});

it('resolves authored file identity after loader dedup and refuses a suffix guess', async () => {
  const { createTestViewer } = await import('./helpers/create-test-viewer');
  const { buildAcmeCoreGlb, driveNodeBySpeed } = await import('./helpers/migrate-769-fixtures');
  const h = await createTestViewer('webgl');
  try {
    await h.viewer.loadModel('identity.glb', { data: await buildAcmeCoreGlb() });
    const nodes = h.viewer.registry!;
    const sensor = driveNodeBySpeed(h.viewer.currentModelRoot!, 222)!;
    const runtimePath = nodes.getPathForNode(sensor)!;
    expect(runtimePath).not.toBe('Cell/CadB/Sep');
    expect(nodes.findNodeForUser('CadB/Sep')).toMatchObject({ node: sensor, via: 'authored' });
    // Attach the sensor output to a node whose identity came from real file decoding.
    nodes.register('Sensor', runtimePath, { SensorOccupied: 'Signals/Occupied' });
    const store = h.viewer.signalStore!;
    store.register('Occupied', 'Signals/Occupied', false, 'PLCInputBool');
    const registry = new CommandRegistry();
    ensureTestFaultCommandsRegistered(registry);
    await registry.preload(TEST_FAULT_COMMAND_IDS);
    const set = (target: string) => registry.execute('test.fault.set', { target, type: 'StuckTrue' }, { origin: 'mcp', viewer: h.viewer });
    const before = store.forceRevision('Occupied');
    expect(await set('Sep_1')).toMatchObject({ ok: false, reason: 'target is only a guess' });
    expect(store.forceRevision('Occupied')).toBe(before);
    expect(await set('CadB/Sep')).toMatchObject({ ok: true, value: { name: 'Occupied' } });
    expect(store.get('Occupied')).toBe(true);
  } finally { h.dispose(); }
});

it('resolves a sensor on an actual materialised occurrence', async () => {
  const { bootNestedViewer, documentBytes, OUTER_URL, findByName } = await import('./helpers/nested-placement-fixture');
  const { h } = await bootNestedViewer();
  try {
    await h.viewer.loadModel('occurrence.glb', { data: await documentBytes([
      { id: 'nid-machine', name: 'Machine_1', url: OUTER_URL },
    ]) });
    await h.viewer.whenSceneReady();
    const nodes = h.viewer.registry!;
    const sensor = findByName(findByName(h.viewer.currentModelRoot!, 'Machine_1')!, 'Slide')!;
    const path = nodes.getPathForNode(sensor)!;
    nodes.register('Sensor', path, { SensorOccupied: 'Signals/OccurrenceOutput' });
    h.viewer.signalStore!.register('OccurrenceOutput', 'Signals/OccurrenceOutput', false, 'PLCInputBool');
    const registry = new CommandRegistry();
    ensureTestFaultCommandsRegistered(registry);
    await registry.preload(TEST_FAULT_COMMAND_IDS);
    expect(await registry.execute('test.fault.set', { target: path, type: 'StuckTrue' }, { origin: 'mcp', viewer: h.viewer }))
      .toMatchObject({ ok: true, value: { name: 'OccurrenceOutput' } });
    expect(h.viewer.signalStore!.get('OccurrenceOutput')).toBe(true);
  } finally { h.dispose(); }
});
