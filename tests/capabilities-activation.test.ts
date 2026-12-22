// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Object3D } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { capabilitiesFor } from '../src/core/rv-capability-registry';
import type {
  CapabilityResult, PluginCapabilitiesFacade, ScenarioActiveService,
} from '../src/core/rv-capabilities';
import type { FeatureBody, FeatureDefinition } from '../src/core/rv-feature-loader';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import type { PluginContext } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';
import { clearAllProblems, getProblem } from '../src/core/hmi/problems-store';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';

declare module '../src/core/rv-capabilities' {
  interface Capabilities {
    'p2708.active': ScenarioActiveService;
    'p2708.other': ScenarioActiveService;
  }
}

const A = 'p2708.active', B = 'p2708.other';
const FEATURE = 'p2708-feature', OWNER = 'p2708-owner', READER = 'p2708-reader';
type Key = typeof A | typeof B;
type Result = CapabilityResult<ScenarioActiveService>;
type Failure = Extract<Result, { ok: false }>['kind'];

function service(): ScenarioActiveService {
  return { current: () => null, onChange: () => () => {} };
}

function expectFailure(result: Result, kind: Failure): void {
  expect(result).toMatchObject({ ok: false, kind, reason: expect.stringMatching(/\S/) });
}

function expectService(result: Result, value: ScenarioActiveService): void {
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.value).toBe(value);
}

function definition(activate: FeatureBody['activate'], key: Key = A, id = FEATURE): FeatureDefinition {
  return { id, label: id, origin: 'community', activation: [], provides: [key], load: async () => ({ activate }) };
}

function install(viewer: RVViewer, id: string, hooks: Partial<RVViewerPlugin> = {}): PluginCapabilitiesFacade {
  let facade!: PluginCapabilitiesFacade;
  viewer.use({ id, init(_viewer, context) { facade = context!.capabilities; }, ...hooks });
  expect(facade, `PluginContext.capabilities missing for ${id}`).toBeDefined();
  return facade;
}

function provider(value: ScenarioActiveService, hooks: Partial<RVViewerPlugin> = {}): RVViewerPlugin {
  let facade: PluginCapabilitiesFacade;
  const provide = () => { facade.provide(A, value); };
  return {
    id: OWNER,
    init(_viewer, context) { facade = context!.capabilities; provide(); },
    onActivate: provide,
    ...hooks,
  };
}

/** Hold the real loader inside load() until the test has observed the pending request. */
function deferredFeature(activate: FeatureBody['activate']) {
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  const load = vi.fn(async () => { await gate; return { activate }; });
  const def: FeatureDefinition = { ...definition(activate), load };
  return { def, open, started: () => vi.waitFor(() => expect(load).toHaveBeenCalledOnce()) };
}

function preserveStorage(key: string) {
  const previous = localStorage.getItem(key);
  return () => {
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  };
}

describe('p2708 PluginContext.capabilities', () => {
  let handle: TestViewerHandle;
  let viewer: RVViewer;
  let reader: PluginCapabilitiesFacade;

  beforeEach(async () => {
    clearAllProblems();
    handle = await createTestViewer('webgl', { desRunner: false });
    viewer = handle.viewer;
    reader = install(viewer, READER);
  });

  afterEach(() => {
    handle?.dispose();
    vi.restoreAllMocks();
    clearAllProblems();
  });

  it('returns failed when the request module cannot be imported', async () => {
    const error = new Error('request chunk unavailable');
    const load = vi.fn(async () => { throw error; });
    const { facade } = capabilitiesFor(viewer, READER, () => null, load);
    const result = await facade.require(A);
    expectFailure(result, 'failed');
    expect(result).toMatchObject({ reason: String(error) });
    expect(load).toHaveBeenCalledOnce();
  });

  it('get returns undefined synchronously without activating a declared feature', () => {
    const def = definition(() => {});
    const load = vi.spyOn(def, 'load');
    viewer.features.define(def);
    expect(reader.get(A)).toBeUndefined();
    expect(load).not.toHaveBeenCalled();
    expect(viewer.features.hasActivationsInFlight()).toBe(false);
  });

  it('activeScenario uses the event latch only while scenario.active has no provider', () => {
    let legacy!: PluginContext;
    viewer.use({ id: 'p2708-legacy', init(_viewer, context) { legacy = context!; } });
    const latched = new Object3D();
    legacy.emit('scenario-activation-changed', { active: latched });
    expect(legacy.activeScenario).toBe(latched);

    let active: Object3D | null = new Object3D();
    const release = install(viewer, OWNER).provide('scenario.active', { ...service(), current: () => active });
    expect(legacy.activeScenario).toBe(active);
    active = null;
    expect(legacy.activeScenario).toBeNull();
    release();
    expect(legacy.activeScenario).toBe(latched);
  });

  it('require activates provides via capability:<key> and returns the plugin service', async () => {
    const value = service();
    viewer.features.define(definition(v => { v.use(provider(value)); }));
    await expect(reader.require(A)).resolves.toEqual({ ok: true, value });
    expect(reader.get(A)).toBe(value);
    expect(viewer.features.statuses()).toContainEqual(expect.objectContaining({
      id: FEATURE, trigger: `capability:${A}`,
    }));
    // The feature declared the key. Its separately installed plugin owns the service.
    viewer.removePlugin(OWNER);
    expect(reader.get(A)).toBeUndefined();
  });

  it('require returns unprovided and reports the undeclared key', async () => {
    expectFailure(await reader.require(A), 'unprovided');
    expect(getProblem(`capability-unprovided:${A}`)).toBeDefined();
    expectFailure(await reader.require(B), 'unprovided');
    install(viewer, OWNER).provide(A, service());
    expect(getProblem(`capability-unprovided:${A}`)).toBeUndefined();
    expect(getProblem(`capability-unprovided:${B}`)).toBeDefined();
  });

  it('require returns unavailable when activation declines', async () => {
    viewer.features.define(definition(() => false as const));
    expectFailure(await reader.require(A), 'unavailable');
    expect(viewer.features.isActive(FEATURE)).toBe(false);
  });

  it('require returns unavailable when the declaration is withdrawn during import', async () => {
    const activate = vi.fn(() => {});
    const feature = deferredFeature(activate);
    viewer.use({ id: 'p2708-declarer', init(v) { v.features.define(feature.def); } });
    const pending = reader.require(A);
    try {
      await feature.started();
      viewer.removePlugin('p2708-declarer');
      expect(viewer.features.isOnDemand(FEATURE)).toBe(false);
    } finally { feature.open(); }
    expectFailure(await pending, 'unavailable');
    await vi.waitFor(() => expect(viewer.features.hasActivationsInFlight()).toBe(false));
    expect(activate).not.toHaveBeenCalled();
  });

  it('require returns not-provided and reports an active feature without a provider', async () => {
    viewer.features.define(definition(() => {}));
    expectFailure(await reader.require(A), 'not-provided');
    expect(viewer.features.isActive(FEATURE)).toBe(true);
    expect(getProblem(`capability-not-provided:${A}`)).toBeDefined();
    install(viewer, OWNER).provide(A, service());
    expect(getProblem(`capability-not-provided:${A}`)).toBeUndefined();
  });

  it('an active feature with a separate switched-off provider returns released without a problem', async () => {
    const value = service();
    viewer.features.define({
      ...definition(v => { v.use(provider(value)); }), plugin: { id: OWNER, userToggle: true },
    });
    await viewer.features.ensure(FEATURE, 'command:p2708-start');
    expect(reader.get(A)).toBe(value);
    viewer.setPluginUserEnabled(OWNER, false);
    expect(viewer.features.isActive(FEATURE)).toBe(true);
    expectFailure(await reader.require(A), 'released');
    expect(getProblem(`capability-not-provided:${A}`)).toBeUndefined();
  });

  it('returns released when switching off the declaring provider also parks its definition', async () => {
    const feature = deferredFeature(() => { owner.provide(A, service()); });
    let owner!: PluginCapabilitiesFacade;
    viewer.use({ id: OWNER, init(v, context) {
      owner = context!.capabilities;
      v.features.define({ ...feature.def, id: OWNER });
    } });
    const pending = reader.require(A);
    try {
      await feature.started();
      viewer.setPluginUserEnabled(OWNER, false);
      expect(viewer.features.isOnDemand(OWNER)).toBe(false);
      expectFailure(await pending, 'released');
    } finally { feature.open(); }
    await vi.waitFor(() => expect(viewer.features.hasActivationsInFlight()).toBe(false));
  });

  it('remembers requester off/on before the request import resumes', async () => {
    const value = service();
    const def = definition(v => { v.use(provider(value)); });
    const load = vi.spyOn(def, 'load');
    viewer.features.define(def);
    const pending = reader.require(A);
    viewer.setPluginUserEnabled(READER, false);
    viewer.setPluginUserEnabled(READER, true);
    expectFailure(await pending, 'released');
    expect(load).not.toHaveBeenCalled();
    expectService(await reader.require(A), value);
  });

  it('require returns failed when the feature body throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    viewer.features.define(definition(() => { throw new Error('p2708 activation failed'); }));
    expectFailure(await reader.require(A), 'failed');
    expect(viewer.features.statuses()).toContainEqual(expect.objectContaining({ id: FEATURE, state: 'failed' }));
  });

  it('a per-call timeout reports the key while a parallel require still succeeds', async () => {
    const value = service();
    const feature = deferredFeature(v => { v.use(provider(value)); });
    viewer.features.define(feature.def);
    const waiting = reader.require(A);
    try {
      await feature.started();
      expectFailure(await reader.require(A, { timeoutMs: 40 }), 'timeout');
      expect(getProblem(`capability-timeout:${A}`)).toBeDefined();
    } finally { feature.open(); }
    expectService(await waiting, value);
    expect(feature.def.load).toHaveBeenCalledOnce();
    expect(getProblem(`capability-timeout:${A}`)).toBeUndefined();
  });

  it.each([NaN, Infinity, 2 ** 31])('keeps waiting for a provider with timeoutMs %s', async timeoutMs => {
    const value = service();
    const feature = deferredFeature(v => { v.use(provider(value)); });
    viewer.features.define(feature.def);
    const pending = reader.require(A, { timeoutMs });
    try {
      await feature.started();
      await new Promise(resolve => setTimeout(resolve, 20));
    } finally { feature.open(); }
    expectService(await pending, value);
  });

  it('unsubscribes earlier listeners if subscribing to feature changes throws', async () => {
    const def = definition(() => {});
    viewer.features.define(def);
    const load = vi.spyOn(def, 'load');
    const off = vi.fn();
    vi.spyOn(reader, 'onChange').mockReturnValueOnce(off);
    vi.spyOn(viewer.features, 'subscribe').mockImplementationOnce(() => { throw new Error('subscribe failed'); });
    expectFailure(await reader.require(A), 'failed');
    expect(off).toHaveBeenCalledOnce();
    expect(load).not.toHaveBeenCalled();
  });

  it.each(['owner off', 'owner removed', 'requester off', 'requester removed', 'viewer end'] as const)(
    'pending require returns released on %s', async action => {
      // The declaration stays live. Its plugin identity identifies the prospective provider.
      const owner = install(viewer, OWNER);
      const feature = deferredFeature(() => { owner.provide(A, service()); });
      viewer.features.define({ ...feature.def, plugin: { id: OWNER, userToggle: true } });
      const pending = reader.require(A, { timeoutMs: 2000 });
      try {
        await feature.started();
        switch (action) {
          case 'owner off': viewer.setPluginUserEnabled(OWNER, false); break;
          case 'owner removed': viewer.removePlugin(OWNER); break;
          case 'requester off': viewer.setPluginUserEnabled(READER, false); break;
          case 'requester removed': viewer.removePlugin(READER); break;
          case 'viewer end': handle.dispose(); break;
        }
        // Release must settle the waiter even if the body never arrives.
        expectFailure(await pending, 'released');
      } finally { feature.open(); }
      await vi.waitFor(() => expect(viewer.features.hasActivationsInFlight()).toBe(false));
      if (action.startsWith('owner') || action === 'viewer end') expect(reader.get(A)).toBeUndefined();
    },
  );

  it('a second provider is refused with a diagnostic and a Problems entry', async () => {
    const first = service();
    const owner = install(viewer, OWNER);
    const other = install(viewer, 'p2708-other');
    const release = owner.provide(A, first);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dispose = other.provide(A, service());
    expect(reader.get(A)).toBe(first);
    expect(typeof dispose).toBe('function');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(A));
    await vi.waitFor(() => expect(getProblem(`capability-duplicate:${A}`)).toMatchObject({
      code: 'capability-duplicate', detail: expect.stringMatching(/\S/),
    }));
    dispose();
    expect(reader.get(A)).toBe(first);
    release();
    other.provide(A, service());
    expect(getProblem(`capability-duplicate:${A}`)).toBeUndefined();
  });

  it('does not report a stale duplicate if a replacement arrives before the diagnostic import', async () => {
    const owner = install(viewer, OWNER);
    const release = owner.provide(A, service());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    reader.provide(A, service());
    release();
    reader.provide(A, service());
    await vi.dynamicImportSettled();
    expect(getProblem(`capability-duplicate:${A}`)).toBeUndefined();
  });

  it('re-providing the same service is quiet and either disposer withdraws it only once', async () => {
    const owner = install(viewer, OWNER);
    const value = service();
    const changed = vi.fn();
    reader.onChange(A, changed);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = owner.provide(A, value);
    const again = owner.provide(A, value);
    await vi.dynamicImportSettled();
    expect(warn).not.toHaveBeenCalled();
    expect(getProblem(`capability-duplicate:${A}`)).toBeUndefined();
    expect(changed).toHaveBeenCalledOnce();
    again();
    expect(reader.get(A)).toBeUndefined();
    first();
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it.each(['switched off', 'released'])('warns once per %s context for refused provide and onChange', state => {
    const owner = install(viewer, OWNER);
    if (state === 'released') viewer.removePlugin(OWNER);
    else viewer.setPluginUserEnabled(OWNER, false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const changed = vi.fn();
    if (state === 'released') owner.onChange(A, changed);
    owner.provide(A, service());
    owner.onChange(A, changed);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(OWNER));
    expect(reader.get(A)).toBeUndefined();
    reader.provide(A, service());
    expect(changed).not.toHaveBeenCalled();
  });

  it('removes its own listeners before withdrawing providers on release', () => {
    const owner = install(viewer, OWNER);
    owner.provide(A, service());
    const own = vi.fn(), external = vi.fn();
    owner.onChange(A, own);
    reader.onChange(A, external);
    viewer.setPluginUserEnabled(OWNER, false);
    expect(own).not.toHaveBeenCalled();
    expect(external).toHaveBeenCalledOnce();
  });

  it('user-off parks the provider and onActivate restores it', () => {
    const value = service();
    const plugin = provider(value);
    const activate = vi.spyOn(plugin, 'onActivate');
    viewer.use(plugin);
    expect(reader.get(A)).toBe(value);
    const seen: (ScenarioActiveService | undefined)[] = [];
    const off = reader.onChange(A, () => { seen.push(reader.get(A)); });
    viewer.setPluginUserEnabled(OWNER, false);
    expect(reader.get(A)).toBeUndefined();
    viewer.setPluginUserEnabled(OWNER, true);
    expect(activate).toHaveBeenCalledOnce();
    expect(reader.get(A)).toBe(value);
    expect(seen).toEqual([undefined, value]);
    off();
  });

  it('a switched-off context refuses late provide until enabled', () => {
    const owner = install(viewer, OWNER);
    viewer.setPluginUserEnabled(OWNER, false);
    owner.provide(A, service());
    expect(reader.get(A)).toBeUndefined();
    viewer.setPluginUserEnabled(OWNER, true);
    const value = service();
    owner.provide(A, value);
    expect(reader.get(A)).toBe(value);
  });

  it('removePlugin releases the provider and closes the old context across reinstall', () => {
    const old = install(viewer, OWNER);
    const value = service();
    old.provide(A, value);
    expect(reader.get(A)).toBe(value);
    viewer.removePlugin(OWNER);
    expect(reader.get(A)).toBeUndefined();
    const next = install(viewer, OWNER);
    old.provide(A, service());
    expect(reader.get(A)).toBeUndefined();
    next.provide(A, value);
    expect(reader.get(A)).toBe(value);
  });

  it('viewer end releases the provider without a removed event and closes its context', () => {
    const owner = install(viewer, OWNER);
    const value = service();
    owner.provide(A, value);
    expect(reader.get(A)).toBe(value);
    const removed = vi.fn();
    viewer.on('plugins-changed', e => { if (e.kind === 'removed' && e.id === OWNER) removed(); });
    handle.dispose();
    expect(removed).not.toHaveBeenCalled();
    expect(reader.get(A)).toBeUndefined();
    owner.provide(A, value);
    expect(reader.get(A)).toBeUndefined();
  });

  it('keeps the service across model clear and replacement', async () => {
    const value = service();
    viewer.use(provider(value));
    const root = new Object3D();
    root.name = 'Cell';
    await viewer.loadModel('p2708-a.glb', { data: await objectToGlb(root) });
    expect(reader.get(A)).toBe(value);
    viewer.clearModel();
    expect(reader.get(A)).toBe(value);
    await viewer.loadModel('p2708-b.glb', { data: await objectToGlb(root) });
    expect(reader.get(A)).toBe(value);
  });

  it('mode switches preserve the provider without change notifications', async ({ onTestFinished }) => {
    onTestFinished(preserveStorage('rv-active-mode'));
    const a = 'p2708-mode-a', b = 'p2708-mode-b';
    viewer.modes.register({ id: a, label: 'A' }).register({ id: b, label: 'B' });
    expect(await viewer.modes.setModeAsync(a)).toBe(true);
    const value = service();
    viewer.use(provider(value, { modes: [a] }));
    expect(reader.get(A)).toBe(value);
    const changed = vi.fn();
    const off = reader.onChange(A, changed);
    expect(await viewer.modes.setModeAsync(b)).toBe(true);
    expect(viewer.isPluginDisabled(OWNER)).toBe(true);
    expect(reader.get(A)).toBe(value);
    expect(await viewer.modes.setModeAsync(a)).toBe(true);
    expect(reader.get(A)).toBe(value);
    expect(changed).not.toHaveBeenCalled();
    off();
  });

  it('onChange observes provider arrival and departure only for its key until unsubscribed', () => {
    const owner = install(viewer, OWNER);
    const value = service();
    const seen: (ScenarioActiveService | undefined)[] = [];
    const off = reader.onChange(A, () => { seen.push(reader.get(A)); });
    owner.provide(B, service());
    const release = owner.provide(A, value);
    expect(seen).toEqual([value]);
    release();
    expect(seen).toEqual([value, undefined]);
    off();
    owner.provide(A, value);
    expect(seen).toHaveLength(2);
  });

  it('redefining a feature replaces its provided keys', async () => {
    const value = service();
    const old = vi.fn(() => {});
    viewer.features.define(definition(old));
    viewer.features.define(definition(v => { install(v, OWNER).provide(B, value); }, B));
    expectFailure(await reader.require(A), 'unprovided');
    expectService(await reader.require(B), value);
    expect(old).not.toHaveBeenCalled();
  });

  it('reactivates a replacement definition after the original feature was active', async () => {
    const owner = install(viewer, OWNER);
    const first = service(), next = service();
    viewer.features.define(definition(() => { owner.provide(A, first); }));
    await viewer.features.ensure(FEATURE, 'command:p2708-start');
    expect(viewer.features.isActive(FEATURE)).toBe(true);
    expect(reader.get(A)).toBe(first);
    viewer.features.define(definition(() => { owner.provide(B, next); }, B));
    expect(viewer.features.isActive(FEATURE)).toBe(false);
    expectService(await reader.require(B), next);
    expect(viewer.features.isActive(FEATURE)).toBe(true);
  });

  it('a parked definition provides no key until restored', async () => {
    const value = service();
    const def = definition(v => { v.use(provider(value)); });
    const load = vi.spyOn(def, 'load');
    viewer.use({ id: 'p2708-declarer', init(v) { v.features.define(def); } });
    viewer.setPluginUserEnabled('p2708-declarer', false);
    expectFailure(await reader.require(A), 'unprovided');
    expect(load).not.toHaveBeenCalled();
    viewer.setPluginUserEnabled('p2708-declarer', true);
    expectService(await reader.require(A), value);
  });

  it('importOnly suppression withdraws the provided key', async () => {
    const key = 'p2708.import';
    const restore = preserveStorage(key);
    const def = definition(() => {});
    const load = vi.spyOn(def, 'load');
    viewer.features.define(def);
    try {
      localStorage.setItem(key, 'off');
      viewer.features.define({
        ...def, importOnly: true,
        importFormats: [{ id: 'p2708', label: 'Fake', extensions: ['fake'], killSwitch: { key, off: ['off'] } }],
      });
      expect(viewer.features.isOnDemand(FEATURE)).toBe(false);
      expectFailure(await reader.require(A), 'unprovided');
      expect(load).not.toHaveBeenCalled();
    } finally { restore(); }
  });

  it('A -> B -> A resolves both requests when synchronous init provides each service', async () => {
    const first = service(), second = service();
    let aToB!: Promise<Result>, bToA!: Promise<Result>;
    viewer.features.define(definition(v => {
      v.use({ id: OWNER, init(_v, ctx) {
        aToB = ctx!.capabilities.require(B);
        ctx!.capabilities.provide(A, first);
      } });
    }));
    viewer.features.define(definition(v => {
      v.use({ id: 'p2708-other', init(_v, ctx) {
        bToA = ctx!.capabilities.require(A);
        ctx!.capabilities.provide(B, second);
      } });
    }, B, 'p2708-second'));
    expectService(await reader.require(A), first);
    expectService(await aToB, second);
    expectService(await bToA, first);
  });

  it('awaiting self-require in activate ends with timeout', async () => {
    // Deliberate D13 violation. Hold activation on its own request until D16 ends the wait.
    let self!: Result;
    viewer.features.define(definition(async v => {
      const owner = install(v, OWNER);
      self = await owner.require(A, { timeoutMs: 40 });
    }));
    await viewer.features.ensure(FEATURE, 'command:p2708-start');
    expectFailure(self, 'timeout');
    expect(getProblem(`capability-timeout:${A}`)).toBeDefined();
  });
});
