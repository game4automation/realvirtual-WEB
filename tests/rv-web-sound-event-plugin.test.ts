// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalValue } from '../src/interfaces/base-industrial-interface';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, PerspectiveCamera, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import { disposeComponentsInSubtree } from '../src/core/engine/rv-scene-loader';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { scopeSignalName } from '../src/core/engine/rv-instance-scope';
import '../src/core/engine/rv-signal-construction';
import { SignalStore, createSignalWriter } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { RVWebSoundEvent } from '../src/core/engine/rv-web-sound-event';
import { setDriveSpeedOverride } from '../src/core/engine/rv-speed-override';
import { SoundSystemPlugin } from '../src/plugins/sound-system-plugin';
import { activate } from '../src/features/web-sound-event.body';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { defineWebSoundEventFeature } from '../src/features/web-sound-event.register';
import { BaseIndustrialInterface, type SignalDescriptor } from '../src/interfaces/base-industrial-interface';
import type { InterfaceSettings } from '../src/interfaces/interface-settings-store';
import { Coalescer } from '../src/interfaces/signal-transport-core';
import { __reloadSoundSettingsForTest, setSoundEnabled } from '../src/core/hmi/sound-settings-store';
import { setAudioContextFactory } from '../src/core/rv-audio-context';
import { clearAllProblems } from '../src/core/hmi/problems-store';
import { FakeAudioContext, fakeAudioFactory, flushMicrotasks } from './helpers/fake-audio';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';

interface EventRig {
  viewer: RVViewer;
  plugin: SoundSystemPlugin;
  component: RVWebSoundEvent;
  store: SignalStore;
  state: { time: number; paused: boolean };
  writer: ReturnType<typeof createSignalWriter>;
  registry: NodeRegistry;
}
function rig(): EventRig {
  const scene = new Scene();
  const registry = new NodeRegistry();
  const store = new SignalStore();
  store.register('Pulse', 'Cell/Pulse', false, 'PLCOutputBool');
  store.register('Other', 'Cell/Other', true, 'PLCOutputBool');
  const writer = createSignalWriter(store, 'test:plc', 'interface');
  const handlers = new Map<string, Set<() => void>>();
  const state = { time: 0, paused: false };
  const plugin = new SoundSystemPlugin();
  const viewer = {
    scene, registry, signalStore: store, signalReapply: new SignalReapplyRegistry(),
    camera: new PerspectiveCamera(), renderer: {},
    get simTime() { return state.time; },
    get isSimulationPaused() { return state.paused; },
    on(event: string, cb: () => void) {
      let set = handlers.get(event);
      if (!set) handlers.set(event, set = new Set());
      set.add(cb);
      return () => { set!.delete(cb); };
    },
    emit(event: string) { for (const cb of handlers.get(event) ?? []) cb(); },
    getPlugin: (id: string) => id === plugin.id ? plugin : undefined,
  } as unknown as RVViewer;
  const features = new FeatureLoader(viewer);
  Object.assign(viewer, { features });
  defineWebSoundEventFeature(features);
  plugin.init(viewer);
  activate(viewer);
  const component = new RVWebSoundEvent(new Object3D());
  component.node.name = 'Event';
  component.node.userData.realvirtual = { WebSoundEvent: {} };
  scene.add(component.node);
  registry.registerNode('Cell/Event', component.node);
  registry.register('WebSoundEvent', 'Cell/Event', component);
  component.Signal = 'Cell/Pulse';
  component.MinInterval = 0;
  component.init({ registry, signalStore: store, scene, reapply: viewer.signalReapply, expectSceneReady: false } as ComponentContext);
  const result = { viewer, plugin, component, store, state, writer, registry };
  rigs.push(result);
  return result;
}

const rigs: EventRig[] = [];
beforeEach(() => {
  localStorage.removeItem('rv-sound-enabled');
  __reloadSoundSettingsForTest();
  setSoundEnabled(false);
  FakeAudioContext.reset();
  setAudioContextFactory(fakeAudioFactory());
  setDriveSpeedOverride(1);
});
afterEach(() => {
  for (const r of rigs.splice(0)) r.plugin.dispose();
  setSoundEnabled(false);
  setAudioContextFactory(null);
  setDriveSpeedOverride(1);
  clearAllProblems();
  vi.unstubAllGlobals();
});
async function start(r: ReturnType<typeof rig>) {
  setSoundEnabled(true);
  await r.plugin.activateFromGesture();
  return vi.spyOn(r.plugin.engine!, 'playEventShot');
}

describe('WebSoundEvent change-driven wiring', () => {
  const touch = (type: string, pointerId = 7) =>
    window.dispatchEvent(new PointerEvent(type, { pointerType: 'touch', pointerId }));
  const pulse = (r: EventRig) => {
    r.writer.set('Pulse', true);
    r.writer.set('Pulse', false);
  };
  it.each(['pointerup', 'touchend'])('decodes the first embedded WAV on %s after a refused activation', async unlock => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['hmi.gameView']);
    const r = rig();
    r.component.Sound = 'Custom';
    r.component.Clip = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQQAAACA/4AA';
    r.component.reapplyConfig();
    const decoder = new OfflineAudioContext(1, 4800, 48000);
    const decode = vi.fn(async (bytes: ArrayBuffer, ctx: FakeAudioContext) => {
      const decoded = await decoder.decodeAudioData(bytes);
      const buffer = ctx.createBuffer(1, decoded.length, decoded.sampleRate);
      buffer.getChannelData().set(decoded.getChannelData(0));
      return buffer;
    });
    FakeAudioContext.decoder = decode;
    setSoundEnabled(true);
    FakeAudioContext.initialState = 'suspended';
    FakeAudioContext.refuseResume = 1;
    touch('pointerdown');
    pulse(r);
    expect(FakeAudioContext.instances).toHaveLength(0);
    touch(unlock);
    await vi.waitFor(() => expect(r.plugin.engine).toBeTruthy());
    expect(r.plugin.gestureArmed).toBe(true);
    const play = vi.spyOn(r.plugin.engine!, 'playEventShot');
    pulse(r); // Outside any activation after the refusal.
    expect(play).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
    touch('pointerdown', 8);
    pulse(r);
    expect(decode).not.toHaveBeenCalled();
    touch(unlock, 8);
    await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce());
    expect(play).toHaveBeenCalledOnce();
    const result = decode.mock.results[0];
    if (result.type !== 'return') throw new Error('Expected the WAV decoder to return a promise');
    const buffer = await result.value;
    expect(buffer.getChannelData().some(sample => sample !== 0)).toBe(true);
    await vi.waitFor(() => expect(FakeAudioContext.instances[0].bufferSourceNodes.filter(n => n.buffer === buffer)).toHaveLength(1));
    expect(r.plugin.gestureArmed).toBe(false);
  });

  it('plan-2738 P5: deferred demo terms — the start pulse under the first touch plays exactly once', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['hmi.gameView']);
    const gate = await import('../src/core/hmi/usage-gate');
    Object.defineProperty(navigator, 'webdriver', { configurable: true, value: false });
    try {
      gate.reserveUsageGate();
      gate.releaseInteraction(); // termsOnFirstAction: usage pending, the scene is free to use
      FakeAudioContext.initialState = 'suspended';
      const r = rig();
      setSoundEnabled(true);
      const { RVSoundEngine } = await r.plugin.prefetch();
      const play = vi.spyOn(RVSoundEngine.prototype, 'playEventShot');
      touch('pointerdown');
      pulse(r); // GameStart_Out rises while the finger is still down
      touch('pointerup');
      await vi.waitFor(() => expect(FakeAudioContext.instances[0]?.state).toBe('running'));
      await vi.waitFor(() => expect(r.plugin.gestureArmed).toBe(false));
      expect(play).toHaveBeenCalledTimes(1);
      touch('touchend');
      await flushMicrotasks();
      expect(play).toHaveBeenCalledTimes(1);
      expect(gate.isUsageLocked()).toBe(true);
      play.mockRestore();
    } finally {
      gate.settleUsageGate();
      delete (navigator as unknown as Record<string, unknown>).webdriver;
    }
  });

  it.each(['mouse', 'pen'])('only tries on pointerdown for %s', async pointerType => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['hmi.gameView']);
    FakeAudioContext.initialState = 'suspended';
    FakeAudioContext.refuseResume = 1;
    const r = rig();
    setSoundEnabled(true);
    await r.plugin.prefetch();
    window.dispatchEvent(new PointerEvent('pointerdown', { pointerType, pointerId: 1 }));
    const ctx = FakeAudioContext.instances[0];
    expect(ctx.counters.resume).toBe(1);
    window.dispatchEvent(new PointerEvent('pointerup', { pointerType, pointerId: 1 }));
    await flushMicrotasks();
    expect(ctx.counters.resume).toBe(1);
    expect(r.plugin.gestureArmed).toBe(true);
  });

  it.each(['refused', 'pending', 'running'])('replays the contact once when pointerup is %s at touchend', async state => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['hmi.gameView']);
    FakeAudioContext.initialState = 'suspended';
    FakeAudioContext.refuseResume = state === 'refused' ? 1 : 0;
    FakeAudioContext.delayed = state === 'pending';
    const r = rig();
    setSoundEnabled(true);
    const { RVSoundEngine } = await r.plugin.prefetch();
    const play = vi.spyOn(RVSoundEngine.prototype, 'playEventShot');
    try {
      touch('pointerdown');
      pulse(r);
      expect(FakeAudioContext.instances).toHaveLength(0);
      touch('pointerup');
      const ctx = FakeAudioContext.instances[0];
      expect(ctx.counters.resume).toBe(1);
      if (state === 'refused') {
        await flushMicrotasks();
        expect(r.plugin.gestureArmed).toBe(true);
        expect(ctx.state).toBe('suspended');
      }
      touch('touchend');
      expect(ctx.counters.resume).toBe(state === 'running' ? 1 : 2);
      if (state === 'pending') {
        ctx.settle(1);
        await flushMicrotasks();
        expect(r.plugin.gestureArmed).toBe(false);
        ctx.settle(0, false); // The earlier refusal must not re-arm or replay.
      }
      await flushMicrotasks();
      expect(r.plugin.gestureArmed).toBe(false);
      expect(play).toHaveBeenCalledOnce();
      expect(play.mock.calls[0][0]).toBe(r.component);
    } finally { play.mockRestore(); }
  });

  it.each(['pointercancel', 'touchcancel', 'blur'])('cancels the touchend retry and replay on %s', async reason => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['hmi.gameView']);
    FakeAudioContext.initialState = 'suspended';
    FakeAudioContext.refuseResume = 1;
    const r = rig();
    setSoundEnabled(true);
    await r.plugin.prefetch();
    touch('pointerdown');
    pulse(r);
    touch('pointerup');
    await flushMicrotasks();
    touch(reason);
    touch('touchend');
    expect(FakeAudioContext.instances[0].counters.resume).toBe(1);
    window.dispatchEvent(new KeyboardEvent('keydown'));
    await flushMicrotasks();
    expect(r.plugin.gestureArmed).toBe(false);
    expect(r.plugin.engine!.activeOneShots()).toBe(0);
  });

  it('keeps the latest eligible edge per source including the start behind another pulse', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['hmi.gameView']);
    const r = rig();
    const other = new RVWebSoundEvent(new Object3D());
    other.node.name = 'OtherEvent';
    other.node.userData.realvirtual = { WebSoundEvent: {} };
    r.viewer.scene.add(other.node);
    r.registry.registerNode('Cell/OtherEvent', other.node);
    r.registry.register('WebSoundEvent', 'Cell/OtherEvent', other);
    other.Signal = 'Cell/Other';
    other.MinInterval = 0;
    other.init({ registry: r.registry, signalStore: r.store, scene: r.viewer.scene,
      reapply: r.viewer.signalReapply, expectSceneReady: false } as ComponentContext);
    setSoundEnabled(true);
    const { RVSoundEngine } = await r.plugin.prefetch();
    const play = vi.spyOn(RVSoundEngine.prototype, 'playEventShot');
    try {
      touch('pointerdown');
      r.writer.set('Other', false);
      r.writer.set('Other', true);
      pulse(r);
      r.writer.set('Other', false);
      r.writer.set('Other', true);
      touch('pointerup', 6);
      expect(FakeAudioContext.instances).toHaveLength(0);
      touch('pointerup');
      await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(2));
      expect(play.mock.calls.map(args => args[0])).toEqual([r.component, other]);
    } finally { play.mockRestore(); }
  });

  it.each(['pointercancel', 'touchcancel', 'blur', 'refusal'])('discards earlier edges on %s', async reason => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['hmi.gameView']);
    const r = rig();
    setSoundEnabled(true);
    touch('pointerdown');
    pulse(r);
    if (reason === 'refusal') {
      FakeAudioContext.initialState = 'suspended';
      FakeAudioContext.refuseResume = 1;
      touch('pointerup');
      await vi.waitFor(() => expect(r.plugin.engine).toBeTruthy());
    } else touch(reason);
    touch('pointerdown', 9);
    touch('pointerup', 9);
    await vi.waitFor(() => expect(r.plugin.gestureArmed).toBe(false));
    expect(r.plugin.engine!.activeOneShots()).toBe(0);
  });

  it.each(['pointerup', 'pointercancel'])('keeps Launch held through second flipper %s and delayed resume', async second => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['hmi.gameView']);
    FakeAudioContext.initialState = 'suspended';
    FakeAudioContext.delayed = true;
    const r = rig();
    setSoundEnabled(true);
    await r.plugin.prefetch();
    touch('pointerdown'); // Launch
    pulse(r);
    touch('pointerdown', 8); // flipper
    touch(second, 8);
    touch('pointerup');
    const ctx = FakeAudioContext.instances[0];
    expect(ctx.state).toBe('suspended');
    await ctx.settleAll();
    await vi.waitFor(() => expect(r.plugin.engine?.activeOneShots()).toBe(1));
    expect(r.plugin.gestureArmed).toBe(false);
  });

  it('keeps the start if one of two overlapping resume attempts fails', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['hmi.gameView']);
    FakeAudioContext.initialState = 'suspended';
    FakeAudioContext.delayed = true;
    const r = rig();
    setSoundEnabled(true);
    await r.plugin.prefetch();
    touch('pointerdown');
    pulse(r);
    touch('pointerdown', 8);
    touch('pointerup', 8);
    touch('pointerup');
    const ctx = FakeAudioContext.instances[0];
    ctx.settle(0, false);
    await vi.waitFor(() => expect(r.plugin.engine).toBeTruthy());
    expect(r.plugin.engine!.activeOneShots()).toBe(0);
    await ctx.settleAll();
    await vi.waitFor(() => expect(r.plugin.engine!.activeOneShots()).toBe(1));
  });

  it('drops pulses after refusal and during retry without a fresh edge', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['hmi.gameView']);
    FakeAudioContext.initialState = 'suspended';
    FakeAudioContext.refuseResume = 1;
    const r = rig();
    setSoundEnabled(true);
    touch('pointerdown');
    touch('pointerup');
    await vi.waitFor(() => expect(r.plugin.engine).toBeTruthy());
    const play = vi.spyOn(r.plugin.engine!, 'playEventShot');
    pulse(r);
    FakeAudioContext.delayed = true;
    touch('pointerdown', 8);
    touch('pointerup', 8);
    touch('blur');
    pulse(r);
    await FakeAudioContext.instances[0].settleAll();
    await vi.waitFor(() => expect(r.plugin.gestureArmed).toBe(false));
    expect(play).not.toHaveBeenCalled();
    expect(r.plugin.engine!.activeOneShots()).toBe(0);
    pulse(r);
    expect(play).toHaveBeenCalledOnce();
  });

  it('a delayed engine drains the newer valid contact once when the first unlock finishes', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['hmi.gameView']);
    const r = rig();
    setSoundEnabled(true);
    const audio = await r.plugin.prefetch();
    let release!: () => void;
    vi.spyOn(r.plugin, 'prefetch').mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve(audio);
    }));
    touch('pointerdown');
    pulse(r);
    touch('pointerup');
    touch('pointerdown', 8);
    pulse(r);
    release();
    await vi.waitFor(() => expect(r.plugin.gestureArmed).toBe(false));
    expect(r.plugin.engine!.activeOneShots()).toBe(1);
    touch('pointerup', 8);
    pulse(r);
    expect(r.plugin.engine!.activeOneShots()).toBe(2);
  });

  it('closed gate waits for a matching touch release without buffering edges', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const r = rig();
    setSoundEnabled(true);
    touch('pointerup');
    touch('touchend');
    expect(FakeAudioContext.instances).toHaveLength(0);
    touch('pointerdown');
    expect(FakeAudioContext.instances).toHaveLength(0);
    pulse(r);
    touch('pointerup');
    expect(FakeAudioContext.instances).toHaveLength(1);
    touch('touchend');
    await vi.waitFor(() => expect(r.plugin.gestureArmed).toBe(false));
    expect(r.plugin.engine!.activeOneShots()).toBe(0);
    pulse(r);
    expect(r.plugin.engine!.activeOneShots()).toBe(1);
  });

  it('decodes an embedded WAV only on a real rising edge and reuses the buffer', async () => {
    const r = rig();
    r.component.Sound = 'Custom';
    r.component.Clip = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQQAAACA/4AA';
    r.component.reapplyConfig();
    await start(r);
    const ctx = FakeAudioContext.instances[0];
    const buffer = ctx.createBuffer(1, 4800, ctx.sampleRate);
    const decode = vi.fn(async (_bytes: ArrayBuffer) => buffer);
    FakeAudioContext.decoder = decode;
    const shots = () => ctx.bufferSourceNodes.filter(src => src.buffer === buffer);
    expect(decode).not.toHaveBeenCalled();
    r.writer.set('Pulse', true);
    await vi.waitFor(() => expect(shots()).toHaveLength(1));
    expect(new Uint8Array(decode.mock.calls[0][0]).length).toBe(48);
    expect(shots()[0].buffer).toBe(buffer);
    r.writer.set('Pulse', false);
    expect(shots()).toHaveLength(1);
    r.writer.set('Pulse', true);
    await vi.waitFor(() => expect(shots()).toHaveLength(2));
    expect(decode).toHaveBeenCalledOnce();
    r.component.dispose();
    expect(r.plugin.engine!.activeOneShots()).toBe(0);
  });

  it.each(['removed', 'suspended'])('drops a custom shot if %s during decode', async reason => {
    const r = rig();
    r.component.Sound = 'Custom';
    r.component.Clip = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQQAAACA/4AA';
    r.component.reapplyConfig();
    await start(r);
    const ctx = FakeAudioContext.instances[0];
    const initialSources = ctx.bufferSourceNodes.length;
    let finish: (() => void) | undefined;
    FakeAudioContext.decoder = () => new Promise(resolve => {
      finish = () => resolve(ctx.createBuffer(1, 4800, ctx.sampleRate));
    });
    r.writer.set('Pulse', true);
    await vi.waitFor(() => expect(finish).toBeDefined());
    if (reason === 'removed') r.component.dispose();
    else await ctx.suspend();
    finish!();
    await new Promise(resolve => setTimeout(resolve, 0));
    await ctx.resume();
    expect(ctx.bufferSourceNodes).toHaveLength(initialSources);
  });

  it('registers through init before the viewer adopts the load registry, without model events', () => {
    const r = rig();
    r.component.dispose();
    Object.assign(r.viewer, { registry: null, signalStore: null });
    const context = {
      registry: r.registry, signalStore: r.store, scene: r.viewer.scene, expectSceneReady: true,
    } as ComponentContext;
    r.component.init(context);
    expect(r.component.isRegistered).toBe(true);
    expect(r.plugin.events).toEqual([r.component]);
    expect(r.plugin.sceneStore.getSnapshot().count).toBe(1);
    setSoundEnabled(true);
    expect(r.store.listenerCount('Pulse')).toBe(1);
    r.component.onSceneReady(context);
    expect(r.store.listenerCount('Pulse')).toBe(1);
    expect(r.plugin.loaded).toBe(false);
    Object.assign(r.viewer, { registry: r.registry, signalStore: r.store });
  });

  it('counts an event-only scene, stays audio-lazy, and isolates two viewers', async () => {
    const a = rig(); const b = rig();
    expect(a.plugin.sceneStore.getSnapshot().count).toBe(1);
    expect(a.plugin.sounds).toEqual([]);
    expect(a.plugin.loaded).toBe(false);
    expect(a.store.listenerCount('Pulse')).toBe(0);
    expect(FakeAudioContext.instances).toHaveLength(0);
    const sa = await start(a); const sb = await start(b);
    a.writer.set('Pulse', true);
    expect(sa).toHaveBeenCalledExactlyOnceWith(a.component, a.component.node, 'Cut', 1, 'Auto');
    expect(sb).not.toHaveBeenCalled();
    b.writer.set('Pulse', true);
    expect(sb).toHaveBeenCalledExactlyOnceWith(b.component, b.component.node, 'Cut', 1, 'Auto');
  });

  it.each(['Rising', 'Falling', 'Both'] as const)('%s sees both changes of a short pulse without rendering', async edge => {
    const r = rig(); r.component.Edge = edge;
    const shot = await start(r);
    r.writer.set('Pulse', true);
    r.writer.set('Pulse', false);
    expect(shot).toHaveBeenCalledTimes(edge === 'Both' ? 2 : 1);
  });

  it('seeds a direct slot at bind time and catches an edge before the next tick', async () => {
    const r = rig();
    r.component.Signal = null; r.component.reapplyConfig();
    const shot = await start(r);
    const manager = new SignalBindingManager(r.store, r.registry);
    Object.assign(r.viewer, { signalBindingManager: manager });
    try {
      manager.bind('event', r.component.node, {
        kind: 'direct-property', componentPath: '.', slot: 'Signal', signal: 'Pulse',
        sourceKind: 'internal', direction: 'plcOutput', enabled: true,
      });
      expect(r.component.active).toBe(true);
      expect(r.store.listenerCount('Pulse')).toBe(1);
      expect(shot).not.toHaveBeenCalled();
      r.writer.set('Pulse', true);
      expect(shot).toHaveBeenCalledTimes(1);
    } finally { manager.dispose(); }
    expect(r.component.active).toBe(false);
    expect(r.store.listenerCount('Pulse')).toBe(0);
  });

  it('reads current levels on enable and field rebind, with silent reset/reapply', async () => {
    const r = rig();
    r.writer.set('Pulse', true);
    const shot = await start(r);
    expect(shot).not.toHaveBeenCalled();
    // A replay with a different level must only replace the edge base.
    const read = vi.spyOn(r.store, 'getBoolByPath').mockReturnValue(false);
    r.viewer.signalReapply.reapplyAll();
    read.mockRestore();
    r.viewer.emit('simulation-reset', undefined);
    expect(shot).not.toHaveBeenCalled();
    r.component.Signal = 'Cell/Other';
    r.component.reapplyConfig(); // already true: no rising edge
    expect(r.store.listenerCount('Pulse')).toBe(0);
    expect(r.store.listenerCount('Other')).toBe(1);
    expect(shot).not.toHaveBeenCalled();
    r.writer.set('Other', false); r.writer.set('Other', true);
    expect(shot).toHaveBeenCalledTimes(1);
    r.component.Signal = null; r.component.reapplyConfig();
    expect(r.store.listenerCount('Other')).toBe(0);
    r.writer.set('Other', false); r.writer.set('Other', true);
    expect(shot).toHaveBeenCalledTimes(1);
  });

  it('limits in simulation seconds through catch-up steps, factor changes, pause/resume and reset', async () => {
    const r = rig(); r.component.Edge = 'Both'; r.component.MinInterval = 0.05;
    const shot = await start(r);
    const change = (value: boolean, dt: number) => {
      // plan-2676: the sim clock advances the nominal step; a factor adds steps, never longer ones.
      if (!r.state.paused) r.state.time += dt;
      r.writer.set('Pulse', value);
    };
    change(true, 0);
    change(false, 1 / 60); // short pulse falling edge is limited
    change(true, 1 / 60);
    change(false, 1 / 60); // third catch-up step reaches 0.05 without a render
    expect(shot).toHaveBeenCalledTimes(2);
    setDriveSpeedOverride(2);
    change(true, 0.05); // 0.05 sim seconds (at factor 2 they pass in 0.025 wall seconds)
    expect(shot).toHaveBeenCalledTimes(3);
    r.state.paused = true;
    r.plugin.onRender(1 / 60); // engine has seen pause; resume happens before its next render
    change(false, 30); // pause updates the base, never the limiter clock
    change(true, 30);
    expect(shot).toHaveBeenCalledTimes(3);
    r.state.paused = false;
    change(false, 0.05);
    expect(shot).toHaveBeenCalledTimes(4);
    r.state.time = 0;
    r.viewer.emit('simulation-reset', undefined);
    change(true, 0); // reset clears the limiter
    expect(shot).toHaveBeenCalledTimes(5);
    // A new event / edit in the other viewer must not reset this limiter.
    rig();
    change(false, 0.001);
    expect(shot).toHaveBeenCalledTimes(5);
  });

  it('releases subscriptions on off, subtree removal, delete/undo/redo, clear and dispose; cancels owner shots', async () => {
    const r = rig();
    await start(r);
    const cancel = vi.spyOn(r.plugin.engine!, 'cancelEventShots');
    expect(r.store.listenerCount('Pulse')).toBe(1);
    setSoundEnabled(false);
    expect(r.store.listenerCount('Pulse')).toBe(0);
    expect(r.viewer.signalReapply.size).toBe(0);
    setSoundEnabled(true);
    expect(r.store.listenerCount('Pulse')).toBe(1);
    r.writer.set('Pulse', true);
    disposeComponentsInSubtree(r.registry, r.component.node); // placement / editor delete path
    expect(cancel).toHaveBeenCalledWith(r.component);
    expect(r.store.listenerCount('Pulse')).toBe(0);
    expect(r.plugin.sceneStore.getSnapshot().count).toBe(0);
    // Undo reconstruction and redo use the same component lifecycle.
    r.component.init({ registry: r.registry, signalStore: r.store, scene: r.viewer.scene, expectSceneReady: false } as ComponentContext);
    expect(r.store.listenerCount('Pulse')).toBe(1);
    r.component.dispose();
    expect(r.store.listenerCount('Pulse')).toBe(0);
    r.component.init({ registry: r.registry, signalStore: r.store, scene: r.viewer.scene, expectSceneReady: false } as ComponentContext);
    r.plugin.onModelCleared();
    expect(r.store.listenerCount('Pulse')).toBe(0);
    expect(r.viewer.signalReapply.size).toBe(0);
    r.plugin.dispose();
    expect(r.plugin.events).toEqual([]);
  });

  it('reconciles parked instances and a previously unresolved binding without replaying an edge', async () => {
    const r = rig();
    const shot = await start(r);
    r.registry.unregisterSubtree(r.component.node);
    r.viewer.emit('editor-structure-changed', { source: 'asset-editor' });
    expect(r.store.listenerCount('Pulse')).toBe(0);
    r.component.Signal = null;
    r.registry.registerNode('Cell/Event', r.component.node);
    r.registry.register('WebSoundEvent', 'Cell/Event', r.component);
    r.viewer.emit('editor-structure-changed', { source: 'asset-editor' });
    expect(r.plugin.events).toEqual([r.component]);
    expect(r.store.listenerCount('Pulse')).toBe(0);
    r.writer.set('Pulse', true);
    r.component.Signal = 'Cell/Pulse';
    r.viewer.emit('editor-structure-changed', { source: 'asset-editor' });
    expect(r.store.listenerCount('Pulse')).toBe(1);
    expect(shot).not.toHaveBeenCalled();
    r.viewer.emit('editor-structure-changed', { source: 'asset-editor' });
    expect(r.store.listenerCount('Pulse')).toBe(1);
    r.writer.set('Pulse', false);
    r.writer.set('Pulse', true);
    expect(shot).toHaveBeenCalledTimes(1);
  });

  it('captures a moving parent at the edge and drops overflowing shots through the engine budget', async () => {
    const r = rig(); r.component.Edge = 'Both';
    await start(r);
    const { audioStats, MAX_ONE_SHOTS_PER_SECOND_FAST, ONE_SHOT_QUEUE } = await import('../src/core/audio/rv-audio-engine');
    const parent = new Object3D(); r.viewer.scene.add(parent); parent.add(r.component.node);
    parent.position.x = 3; r.component.node.position.x = 2;
    r.writer.set('Pulse', true);
    expect(FakeAudioContext.instances[0].pannerNodes.at(-1)!.positionX.value).toBe(5);
    setDriveSpeedOverride(8);
    const dropped = audioStats.droppedOneShots;
    for (let i = 0; i < MAX_ONE_SHOTS_PER_SECOND_FAST + ONE_SHOT_QUEUE + 2; i++) r.writer.set('Pulse', i % 2 === 1);
    expect(r.plugin.engine!.pendingOneShots).toBe(ONE_SHOT_QUEUE);
    expect(audioStats.droppedOneShots - dropped).toBe(2);
    r.component.dispose();
    expect(r.plugin.engine!.pendingOneShots).toBe(0);
    expect(r.plugin.engine!.activeOneShots()).toBe(0);
  });

  it('previews once with sound off, paused and without a signal, then releases the context on ended', async () => {
    const r = rig(); r.state.paused = true;
    r.component.Signal = null; r.component.reapplyConfig();
    const result = commandRegistry.execute('sound.preview', { path: 'Cell/Event', componentType: 'WebSoundEvent' },
      { viewer: r.viewer, origin: 'ui' });
    expect(FakeAudioContext.instances).toHaveLength(1); // synchronous in the click tick
    expect((await result).ok).toBe(true);
    expect(r.plugin.engine!.activeOneShots()).toBe(1);
    expect(r.store.listenerCount('Pulse')).toBe(0);
    const ctx = FakeAudioContext.instances[0];
    expect(ctx.state).toBe('running');
    for (const node of [...ctx.oscillatorNodes, ...ctx.bufferSourceNodes]) node.end();
    expect(r.plugin.engine!.previewing).toBe(false);
    expect(ctx.state).toBe('suspended');
  });

  it('removal while preview activation is pending prevents late playback', async () => {
    const r = rig();
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const prefetch = r.plugin.prefetch.bind(r.plugin);
    const spy = vi.spyOn(r.plugin, 'prefetch').mockImplementation(async () => { await gate; return prefetch(); });
    const result = commandRegistry.execute('sound.preview', { path: 'Cell/Event', componentType: 'WebSoundEvent' },
      { viewer: r.viewer, origin: 'ui' });
    r.component.dispose(); finish();
    expect((await result).ok).toBe(true);
    expect(r.plugin.engine!.activeOneShots()).toBe(0);
    expect(r.plugin.engine!.previewing).toBe(false);
    spy.mockRestore();
  });

  it('waits for an already activating feature even when the engine finishes first, keeping the gesture context alive', async () => {
    const r = rig();
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    r.viewer.features.define({ id: 'web-sound-event', label: 'Signal event sounds', origin: 'core',
      activation: ['component:WebSoundEvent'], load: async () => { await gate; return { activate }; } });
    const activation = r.viewer.features.ensure('web-sound-event', 'component:WebSoundEvent');
    const result = commandRegistry.execute('sound.preview', { path: 'Cell/Event', componentType: 'WebSoundEvent' },
      { viewer: r.viewer, origin: 'ui' });
    await vi.waitFor(() => expect(r.plugin.engine).not.toBeNull());
    expect(r.plugin.engine!.previewing).toBe(false);
    expect(FakeAudioContext.instances[0].state).toBe('running');
    const preview = vi.spyOn(r.plugin.engine!, 'previewEventShot');
    finish(); await activation;
    expect((await result).ok).toBe(true);
    expect(preview).toHaveBeenCalledTimes(1);
    expect(r.plugin.engine!.activeOneShots()).toBe(1);
  });
});

/** Real interface input-buffer / initial-sync lifecycle, without a network endpoint. */
class TestInterface extends BaseIndustrialInterface {
  readonly id = 'test-interface';
  readonly name = 'Test interface';
  readonly protocolName = 'Test';
  protected async doConnect() {}
  protected doDisconnect() {}
  protected sendSignals() {}
  protected async doDiscoverSignals(): Promise<SignalDescriptor[]> {
    return [{ name: 'Pulse', type: 'bool', direction: 'output', initialValue: false }];
  }
  receive(values: Record<string, SignalValue>) { this.bufferIncoming(values); }
  commit(relay?: () => void) {
    this.onFixedUpdatePre(1 / 60);
    relay?.();
    this.onFixedUpdatePost(1 / 60);
  }
}

describe('WebSoundEvent transport boundary and initial sync', () => {
  it('suppresses the reconnect snapshot and plays the next genuine edge', async () => {
    const r = rig(); const shot = await start(r);
    const iface = new TestInterface();
    iface.onModelLoaded({} as LoadResult, r.viewer);
    try {
      await iface.connect({ autoConnect: false } as InterfaceSettings);
      iface.receive({ Pulse: false }); iface.commit();
      iface.disconnect();
      // Remote changes while disconnected; reconnect delivers the new level.
      await iface.connect({ autoConnect: false } as InterfaceSettings);
      iface.receive({ Pulse: true }); iface.commit();
      expect(shot).not.toHaveBeenCalled();
      iface.receive({ Pulse: false }); iface.commit();
      iface.receive({ Pulse: true }); iface.commit();
      expect(shot).toHaveBeenCalledTimes(1);
    } finally { iface.dispose(); }
  });

  it('also suppresses the snapshot relayed later by the real CONNECT binding PRE tick', async () => {
    const r = rig();
    const root = new Object3D(); root.name = 'Conv';
    root.userData.realvirtual = { Conveyor: {}, InstanceScope: {} };
    r.viewer.scene.add(root); r.registry.registerNode('Conv', root);
    r.store.register(scopeSignalName('Conv', 'Flow.Run'), 'Conv/Flow.Run', false, 'PLCOutputBool');
    r.component.Signal = 'Conv/Flow.Run'; r.component.reapplyConfig();
    const manager = new SignalBindingManager(r.store, r.registry);
    Object.assign(r.viewer, { signalBindingManager: manager });
    manager.bind('conv', root, { slot: 'Flow.Run', signal: 'Pulse', interfaceId: 'test-interface',
      direction: 'plcOutput', enabled: true });
    expect(manager.getConnectSourceForTarget(scopeSignalName('Conv', 'Flow.Run'))).toBe('Pulse');
    const iface = new TestInterface(); iface.onModelLoaded({} as LoadResult, r.viewer);
    const shot = await start(r);
    const relay = () => manager.tick(1 / 60);
    try {
      await iface.connect({ autoConnect: false } as InterfaceSettings);
      iface.receive({ Pulse: false }); iface.commit(relay);
      iface.disconnect(); relay();
      await iface.connect({ autoConnect: false } as InterfaceSettings);
      iface.receive({ Pulse: true }); iface.commit(relay);
      expect(r.store.getBoolByPath('Conv/Flow.Run')).toBe(true);
      expect(shot).not.toHaveBeenCalled();
      iface.receive({ Pulse: false }); iface.commit(relay);
      iface.receive({ Pulse: true }); iface.commit(relay);
      expect(shot).toHaveBeenCalledTimes(1);
    } finally { iface.dispose(); manager.dispose(); }
  });

  it('suppresses reconnect snapshots on an initially empty SlotIO Signal as well', async () => {
    const r = rig();
    r.component.Signal = null; r.component.reapplyConfig();
    const manager = new SignalBindingManager(r.store, r.registry);
    Object.assign(r.viewer, { signalBindingManager: manager });
    manager.bind('event', r.component.node, {
      kind: 'direct-property', componentPath: '.', slot: 'Signal', signal: 'Pulse',
      interfaceId: 'test-interface', direction: 'plcOutput', enabled: true,
    });
    const iface = new TestInterface(); iface.onModelLoaded({} as LoadResult, r.viewer);
    const shot = await start(r);
    const relay = () => manager.tick(1 / 60);
    try {
      await iface.connect({ autoConnect: false } as InterfaceSettings);
      iface.receive({ Pulse: false }); iface.commit(relay);
      expect(r.component.active).toBe(true);
      iface.disconnect(); relay();
      await iface.connect({ autoConnect: false } as InterfaceSettings);
      iface.receive({ Pulse: true }); iface.commit(relay);
      expect(r.component.signalValue).toBe(true);
      expect(shot).not.toHaveBeenCalled();
      r.viewer.signalReapply.reapplyAll();
      expect(shot).not.toHaveBeenCalled();
      iface.receive({ Pulse: false }); iface.commit(relay);
      iface.receive({ Pulse: true }); iface.commit(relay);
      expect(shot).toHaveBeenCalledTimes(1);
    } finally { iface.dispose(); manager.dispose(); }
  });

  it('only guarantees edges reaching the store: coalescer and input buffer both collapse pulses', async () => {
    const r = rig(); r.component.Edge = 'Both';
    const shot = await start(r);
    const iface = new TestInterface();
    iface.onModelLoaded({} as LoadResult, r.viewer);
    try {
      await iface.connect({ autoConnect: false } as InterfaceSettings);
      iface.receive({ Pulse: false }); iface.commit();
      const coalescer = new Coalescer();
      coalescer.merge({ Pulse: true }); coalescer.merge({ Pulse: false });
      iface.receive(coalescer.drain()!); iface.commit();
      expect(shot).not.toHaveBeenCalled();
      coalescer.merge({ Pulse: true }); iface.receive(coalescer.drain()!);
      coalescer.merge({ Pulse: false }); iface.receive(coalescer.drain()!);
      iface.commit(); // second transport drain overwrote the first before commit
      expect(shot).not.toHaveBeenCalled();
      coalescer.merge({ Pulse: true }); iface.receive(coalescer.drain()!); iface.commit();
      coalescer.merge({ Pulse: false }); iface.receive(coalescer.drain()!); iface.commit();
      expect(shot).toHaveBeenCalledTimes(2);
    } finally { iface.dispose(); }
  });
});
