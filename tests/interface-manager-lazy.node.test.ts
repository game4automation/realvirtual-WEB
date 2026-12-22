// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InterfaceManager } from '../src/interfaces/interface-manager';
import { BaseIndustrialInterface, type SignalDescriptor } from '../src/interfaces/base-industrial-interface';
import { INTERFACE_DEFAULTS, loadInterfaceSettings } from '../src/interfaces/interface-settings-store';
import { INTERFACE_FEATURES, registerInterfaceFeatures } from '../src/features/interfaces.register';
import { FeatureLoader, type FeatureBody } from '../src/core/rv-feature-loader';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import type { RVViewer } from '../src/core/rv-viewer';
import type { PluginContext } from '../src/core/rv-plugin-context';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import { MqttInterface } from '../src/interfaces/mqtt-interface';
import { TwinCatHmiInterface } from '../src/interfaces/twincat-hmi-interface';
import { CtrlXInterface } from '../src/interfaces/ctrlx-interface';
import { activate as mqttBody } from '../src/features/interface-mqtt.body';
import { activate as twinCatBody } from '../src/features/interface-twincat-hmi.body';
import { activate as ctrlxBody } from '../src/features/interface-ctrlx.body';

vi.mock('../src/interfaces/interface-settings-store', async importOriginal => ({
  ...await importOriginal<typeof import('../src/interfaces/interface-settings-store')>(),
  loadInterfaceSettings: vi.fn(),
}));
// Deferred terms (fix/demo-onboarding-quiet): activate() asks for the terms on a user connect;
// these tests run with the terms already settled unless a test flips the two doubles.
const termsGate = vi.hoisted(() => ({ needs: false, accept: true, asked: [] as string[] }));
vi.mock('../src/core/hmi/usage-gate', () => ({
  isUsageLocked: () => false, whenUsageGranted: () => Promise.resolve(),
  needsTermsForAction: () => termsGate.needs,
  requireTermsForAction: async (action: string) => { termsGate.asked.push(action); return termsGate.accept; },
  TERMS_REFUSAL: 'Terms of use not accepted.',
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

class FakeAdapter extends BaseIndustrialInterface {
  constructor(readonly id: string, readonly protocolName = id) { super(); }
  override connect = vi.fn(async () => {});
  override disconnect = vi.fn();
  override onModelLoaded = vi.fn();
  protected async doConnect(): Promise<void> {}
  protected doDisconnect(): void {}
  protected sendSignals(): void {}
  protected async doDiscoverSignals(): Promise<SignalDescriptor[]> { return []; }
}

const settings = { ...INTERFACE_DEFAULTS, autoConnect: false };
const managers: InterfaceManager[] = [];
function harness(ensure?: (id: string) => Promise<void>) {
  const manager = new InterfaceManager();
  managers.push(manager);
  const viewer = {
    getPlugin: (id: string) => id === manager.id ? manager : undefined,
    loadTrust: { trusted: true }, modelProvenance: { trusted: true },
  } as unknown as RVViewer;
  const loader = new FeatureLoader(viewer);
  const ensureFeature = vi.fn(ensure ?? ((id: string) => loader.ensure(id, 'command:interface.connect')));
  const context = {
    ensureFeature, requestLiveAttach: vi.fn(async () => true),
    setLiveAttachState: vi.fn(), isModelLoadInProgress: () => true,
  } satisfies Partial<PluginContext>;
  manager.init(viewer, context as unknown as PluginContext);
  return { manager, viewer, loader, ensureFeature, context };
}

beforeEach(() => {
  clearAllProblems();
  vi.mocked(loadInterfaceSettings).mockReturnValue(settings);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose();
  clearAllProblems();
  vi.restoreAllMocks();
});

describe('InterfaceManager on-demand protocols (plan-2431)', () => {
  it('awaits one granted reservation before loading and keeps it through connect', async () => {
    const reservation = deferred<boolean>();
    const loading = deferred<void>();
    const loadCalled = deferred<void>();
    const { manager, context, ensureFeature } = harness(() => {
      expect(reserved).toBe(true);
      loadCalled.resolve();
      return loading.promise;
    });
    let reserved = false;
    context.requestLiveAttach.mockImplementation(async () => {
      reserved = await reservation.promise;
      return reserved;
    });
    const declaration = INTERFACE_FEATURES[0];
    const adapter = new FakeAdapter(declaration.interfaceId);
    manager.declareInterface(declaration).registerFactory(adapter.id, () => adapter);
    const activation = manager.activate(adapter.id, settings);
    expect(context.requestLiveAttach).toHaveBeenCalledWith('interfaceActive');
    expect(ensureFeature).not.toHaveBeenCalled();
    reservation.resolve(true);
    await loadCalled.promise;
    expect(reserved).toBe(true);
    expect(adapter.connect).not.toHaveBeenCalled();
    expect(context.requestLiveAttach).toHaveBeenCalledTimes(1);
    loading.resolve();
    await activation;
    expect(adapter.connect).toHaveBeenCalledTimes(1);
    expect(context.requestLiveAttach).toHaveBeenCalledTimes(1);
    expect(context.setLiveAttachState).not.toHaveBeenCalled();
  });

  it('does not load when the reservation is denied', async () => {
    const { manager, context, ensureFeature } = harness();
    const declaration = INTERFACE_FEATURES[0];
    const factory = vi.fn(() => new FakeAdapter(declaration.interfaceId));
    manager.declareInterface(declaration).registerFactory(declaration.interfaceId, factory);
    context.requestLiveAttach.mockResolvedValue(false);
    await manager.activate(declaration.interfaceId, settings);
    expect(context.requestLiveAttach).toHaveBeenCalledExactlyOnceWith('interfaceActive');
    expect(ensureFeature).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
    expect(manager.getActive()).toBeNull();
  });

  it.each(['rejected load', 'missing factory', 'unknown id'])('releases the reservation on %s without an active interface', async failure => {
    const loading = deferred<void>();
    const loadCalled = deferred<void>();
    const { manager, context } = harness(() => { loadCalled.resolve(); return loading.promise; });
    let reserved = false;
    context.requestLiveAttach.mockImplementation(async () => { reserved = true; return true; });
    context.setLiveAttachState.mockImplementation((_kind, active) => { reserved = active; });
    const declaration = INTERFACE_FEATURES[0];
    if (failure !== 'unknown id') manager.declareInterface(declaration);
    const activation = manager.activate(declaration.interfaceId, settings);
    const rejection = expect(activation).rejects.toThrow(failure === 'rejected load' ? 'Chunk unavailable' : 'not registered');
    if (failure !== 'unknown id') {
      await loadCalled.promise;
      expect(context.requestLiveAttach).toHaveBeenCalledExactlyOnceWith('interfaceActive');
      if (failure === 'rejected load') loading.reject(new Error('Chunk unavailable'));
      else loading.resolve();
    }
    await rejection;
    expect(manager.getActive()).toBeNull();
    expect(reserved).toBe(false);
    expect(context.setLiveAttachState).toHaveBeenCalledWith('interfaceActive', false);
  });

  it.each(['deactivate', 'onModelCleared'] as const)('%s during reservation prevents loading and releases a late grant', async cancel => {
    const reservation = deferred<boolean>();
    const { manager, context, ensureFeature } = harness();
    let reserved = false;
    context.requestLiveAttach.mockImplementation(async () => {
      reserved = await reservation.promise;
      return reserved;
    });
    context.setLiveAttachState.mockImplementation((_kind, active) => { reserved = active; });
    const declaration = INTERFACE_FEATURES[0];
    const adapter = new FakeAdapter(declaration.interfaceId);
    manager.declareInterface(declaration).registerFactory(adapter.id, () => adapter);
    const activation = manager.activate(adapter.id, settings);
    manager[cancel]();
    reservation.resolve(true);
    await activation;
    expect(reserved).toBe(false);
    expect(context.requestLiveAttach).toHaveBeenCalledExactlyOnceWith('interfaceActive');
    expect(ensureFeature).not.toHaveBeenCalled();
    expect(adapter.connect).not.toHaveBeenCalled();
    expect(manager.getActive()).toBeNull();
  });

  it.each(INTERFACE_FEATURES)('cold auto-connect loads $interfaceId before connecting', async declaration => {
    const { manager, viewer, loader, ensureFeature } = harness();
    const body = deferred<FeatureBody>();
    const loadCalled = deferred<void>();
    const adapter = new FakeAdapter(declaration.interfaceId);
    const factory = vi.fn(() => adapter);
    manager.declareInterface(declaration);
    const load = vi.fn(() => { loadCalled.resolve(); return body.promise; });
    loader.define({ id: declaration.featureId, label: declaration.protocolName, origin: 'core',
      activation: ['command:interface.connect'], load });
    vi.mocked(loadInterfaceSettings).mockReturnValue({ ...settings, activeType: declaration.interfaceId, autoConnect: true });
    const activation = vi.spyOn(manager, 'activate');
    manager.onModelLoaded({} as LoadResult, viewer);
    await loadCalled.promise;
    expect(ensureFeature).toHaveBeenCalledWith(declaration.featureId);
    expect(load).toHaveBeenCalledTimes(1);
    expect(adapter.connect).not.toHaveBeenCalled();
    body.resolve({ activate: () => { manager.registerFactory(declaration.interfaceId, factory); } });
    await activation.mock.results[0].value;
    expect(factory).toHaveBeenCalledTimes(1);
    expect(adapter.connect).toHaveBeenCalledWith(expect.objectContaining({ activeType: declaration.interfaceId, autoConnect: true }));
    expect(manager.getActive()).toBe(adapter);
  });

  it.each(['websocket-realtime', 'custom'])('registered %s connects without ensuring a feature', async id => {
    const { manager, ensureFeature } = harness();
    const adapter = new FakeAdapter(id);
    manager.register(adapter);
    await manager.activate(id, settings);
    expect(adapter.connect).toHaveBeenCalledTimes(1);
    expect(ensureFeature).not.toHaveBeenCalled();
  });

  it('a registered instance wins over the declaration and factory', async () => {
    const { manager, ensureFeature } = harness();
    const declaration = INTERFACE_FEATURES[0];
    const adapter = new FakeAdapter(declaration.interfaceId, 'Custom MQTT');
    const factory = vi.fn(() => new FakeAdapter(declaration.interfaceId));
    manager.declareInterface(declaration).registerFactory(declaration.interfaceId, factory).register(adapter);
    await manager.activate(adapter.id, settings);
    expect(adapter.connect).toHaveBeenCalledTimes(1);
    expect(factory).not.toHaveBeenCalled();
    expect(ensureFeature).not.toHaveBeenCalled();
    expect(manager.getAvailable()).toEqual([{ interfaceId: adapter.id, protocolName: adapter.protocolName }]);
  });

  it.each(['deactivate', 'onModelCleared'] as const)('%s during loading prevents a late connection', async cancel => {
    const loading = deferred<void>();
    const loadCalled = deferred<void>();
    const { manager, context } = harness(() => { loadCalled.resolve(); return loading.promise; });
    let reserved = false;
    context.requestLiveAttach.mockImplementation(async () => { reserved = true; return true; });
    context.setLiveAttachState.mockImplementation((_kind, active) => { reserved = active; });
    const declaration = INTERFACE_FEATURES[0];
    const adapter = new FakeAdapter(declaration.interfaceId);
    manager.declareInterface(declaration).registerFactory(adapter.id, () => adapter);
    const activation = manager.activate(adapter.id, settings);
    await loadCalled.promise;
    expect(reserved).toBe(true);
    manager[cancel]();
    loading.resolve();
    await activation;
    expect(adapter.connect).not.toHaveBeenCalled();
    expect(manager.getActive()).toBeNull();
    expect(reserved).toBe(false);
    expect(context.setLiveAttachState).toHaveBeenCalledWith('interfaceActive', false);
  });

  it('dispose during loading prevents construction and releases the reservation', async () => {
    const loading = deferred<void>();
    const loadCalled = deferred<void>();
    const { manager, context } = harness(() => { loadCalled.resolve(); return loading.promise; });
    const declaration = INTERFACE_FEATURES[0];
    const adapter = new FakeAdapter(declaration.interfaceId);
    const factory = vi.fn(() => adapter);
    manager.declareInterface(declaration).registerFactory(adapter.id, factory);
    const activation = manager.activate(adapter.id, settings);
    await loadCalled.promise;
    manager.dispose();
    context.setLiveAttachState.mockClear();
    loading.resolve();
    await expect(activation).resolves.toBeUndefined();
    expect(factory).not.toHaveBeenCalled();
    expect(manager.getRegistered().size).toBe(0);
    expect(manager.getActive()).toBeNull();
    expect(adapter.connect).not.toHaveBeenCalled();
    expect(context.setLiveAttachState).toHaveBeenCalledWith('interfaceActive', false);
  });

  it('drops a second activation while the first is loading (F4)', async () => {
    const loading = deferred<void>();
    const { manager, ensureFeature } = harness(() => loading.promise);
    const first = new FakeAdapter('mqtt');
    const second = new FakeAdapter('custom');
    manager.declareInterface(INTERFACE_FEATURES[0]).registerFactory(first.id, () => first).register(second);
    const activation = manager.activate(first.id, settings);
    await manager.activate(second.id, settings);
    expect(second.connect).not.toHaveBeenCalled();
    expect(ensureFeature).toHaveBeenCalledTimes(1);
    loading.resolve();
    await activation;
    expect(first.connect).toHaveBeenCalledTimes(1);
    expect(manager.getActive()).toBe(first);
  });

  it('reports a rejected import and clears the problem after a successful retry', async () => {
    const { manager, loader } = harness();
    const declaration = INTERFACE_FEATURES[0];
    const failed = deferred<FeatureBody>();
    const loadCalled = deferred<void>();
    const retried = deferred<FeatureBody>();
    const adapter = new FakeAdapter(declaration.interfaceId);
    const load = vi.fn<() => Promise<FeatureBody>>()
      .mockImplementationOnce(() => { loadCalled.resolve(); return failed.promise; }).mockImplementationOnce(() => retried.promise);
    manager.declareInterface(declaration);
    loader.define({ id: declaration.featureId, label: declaration.protocolName, origin: 'core',
      activation: ['command:interface.connect'], load });
    const activation = manager.activate(adapter.id, settings);
    const rejection = expect(activation).rejects.toThrow('Chunk unavailable');
    await loadCalled.promise;
    failed.reject(new Error('Chunk unavailable'));
    await rejection;
    const problemId = `feature-load-failed:${declaration.featureId}`;
    expect(getProblems().some(problem => problem.id === problemId)).toBe(true);
    expect(adapter.connect).not.toHaveBeenCalled();
    const retry = manager.activate(adapter.id, settings);
    retried.resolve({ activate: () => { manager.registerFactory(adapter.id, () => adapter); } });
    await retry;
    expect(load).toHaveBeenCalledTimes(2);
    expect(adapter.connect).toHaveBeenCalledTimes(1);
    expect(getProblems().some(problem => problem.id === problemId)).toBe(false);
  });

  it('lists declarations and instances without loading an adapter', () => {
    const { manager, viewer, loader, ensureFeature } = harness();
    Object.assign(viewer, { features: loader });
    registerInterfaceFeatures(viewer);
    manager.register(new FakeAdapter('custom', 'Custom'));
    expect(manager.getAvailable()).toEqual([
      ...INTERFACE_FEATURES.map(({ interfaceId, protocolName }) => ({ interfaceId, protocolName })),
      { interfaceId: 'custom', protocolName: 'Custom' },
    ]);
    expect([...manager.getRegistered().keys()]).toEqual(['custom']);
    expect(loader.statuses().map(status => status.state)).toEqual(['declared', 'declared', 'declared']);
    expect(ensureFeature).not.toHaveBeenCalled();
  });

  it.each([
    { declaration: INTERFACE_FEATURES[0], Adapter: MqttInterface, activate: mqttBody },
    { declaration: INTERFACE_FEATURES[1], Adapter: TwinCatHmiInterface, activate: twinCatBody },
    { declaration: INTERFACE_FEATURES[2], Adapter: CtrlXInterface, activate: ctrlxBody },
  ])('body and adapter agree with $declaration.interfaceId and preserve the first factory', async ({ declaration, Adapter, activate }) => {
    const adapter = new Adapter();
    expect(adapter.id).toBe(declaration.interfaceId);
    expect(adapter.protocolName).toBe(declaration.protocolName);
    adapter.dispose();
    const { manager, viewer, ensureFeature } = harness();
    const factories: Array<ReturnType<typeof vi.fn<() => BaseIndustrialInterface>>> = [];
    const registerFactory = manager.registerFactory.bind(manager);
    vi.spyOn(manager, 'registerFactory').mockImplementation((id, factory) => {
      expect(id).toBe(declaration.interfaceId);
      const tracked = vi.fn(factory);
      factories.push(tracked);
      return registerFactory(id, tracked);
    });
    activate(viewer);
    activate(viewer);
    expect(factories).toHaveLength(2);
    expect(manager.getRegistered().size).toBe(0);
    manager.declareInterface(declaration);
    ensureFeature.mockResolvedValue(undefined);
    // Real constructors are safe in Node; prevent network and model hooks during activation.
    vi.spyOn(Adapter.prototype, 'connect').mockResolvedValue(undefined);
    vi.spyOn(Adapter.prototype, 'onModelLoaded').mockImplementation(() => {});
    await manager.activate(declaration.interfaceId, settings);
    expect(factories[0]).toHaveBeenCalledTimes(1);
    expect(factories[1]).not.toHaveBeenCalled();
    expect(manager.getRegistered().size).toBe(1);
    expect(manager.getActive()).toBeInstanceOf(Adapter);
  });
});

describe('InterfaceManager deferred terms (fix/demo-onboarding-quiet)', () => {
  afterEach(() => { termsGate.needs = false; termsGate.accept = true; termsGate.asked.length = 0; });

  it('a refused terms request on a user connect reserves, loads and connects nothing', async () => {
    termsGate.needs = true; termsGate.accept = false;
    const { manager, context, ensureFeature } = harness();
    const declaration = INTERFACE_FEATURES[0];
    const factory = vi.fn(() => new FakeAdapter(declaration.interfaceId));
    manager.declareInterface(declaration).registerFactory(declaration.interfaceId, factory);
    await expect(manager.activate(declaration.interfaceId, settings)).rejects.toThrow('Terms of use not accepted.');
    expect(termsGate.asked).toEqual(['Connect industrial interface']);
    expect(context.requestLiveAttach).not.toHaveBeenCalled();
    expect(ensureFeature).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
    expect(manager.getActive()).toBeNull();
  });

  it('the background auto-connect never asks for the terms', async () => {
    termsGate.needs = true; termsGate.accept = false;
    const { manager } = harness();
    const adapter = new FakeAdapter('custom');
    manager.register(adapter);
    await manager.activate(adapter.id, settings, { background: true });
    expect(termsGate.asked).toEqual([]);
    expect(adapter.connect).toHaveBeenCalledTimes(1);
  });
});
