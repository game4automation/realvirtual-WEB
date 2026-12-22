// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import {
  MAX_ONE_SHOTS, MAX_ONE_SHOTS_PER_SECOND_FAST, ONE_SHOT_QUEUE, RVSoundEngine, audioStats,
  setAudioContextFactory, type SoundSourceView,
} from '../src/core/audio/rv-audio-engine';
import { eventClipOf, setSoundClipFetcher, setSoundClipLibraryLoader } from '../src/core/audio/rv-sound-clips';
import { CLIP_CALIB } from '../src/core/audio/rv-sample-voices';
import { playEventSound } from '../src/core/audio/rv-synth-events';
import { fillNoise, playEndStop, playValveTick, type OneShotContext } from '../src/core/audio/rv-synth-pneumatic';
import { SOUND_EVENT_MOTOR_START } from '../src/core/audio/rv-sound-sampler';
import type { WebSoundEventRender, WebSoundEventSound } from '../src/core/engine/rv-web-sound-event';
import {
  FakeAudioContext, FakeBuffer, FakeBufferSource, FakeNode, FakeOscillator, fakeAudioFactory, flushMicrotasks,
} from './helpers/fake-audio';

const KINDS: WebSoundEventSound[] = ['Cut', 'Click', 'Clack', 'Valve', 'Beep'];
const engines: RVSoundEngine[] = [];

beforeEach(() => { FakeAudioContext.reset(); setAudioContextFactory(fakeAudioFactory()); });
afterEach(() => {
  for (const e of engines.splice(0)) e.dispose();
  setAudioContextFactory(null);
  FakeAudioContext.reset();
});

function nodes(ctx: FakeAudioContext): FakeNode[] {
  return [...ctx.gainNodes, ...ctx.oscillatorNodes, ...ctx.bufferSourceNodes, ...ctx.biquadNodes, ...ctx.pannerNodes];
}
function sources(list: FakeNode[]): (FakeOscillator | FakeBufferSource)[] {
  return list.filter((n): n is FakeOscillator | FakeBufferSource => n instanceof FakeOscillator || n instanceof FakeBufferSource);
}
function released(list: FakeNode[]): void {
  expect(list.length).toBeGreaterThan(0);
  for (const n of list) { expect(n.disconnected, n.kind).toBe(true); expect(n.connections, n.kind).toHaveLength(0); }
  for (const src of sources(list)) expect(src.onended).toBeNull();
}
function noise(ctx: FakeAudioContext): AudioBuffer {
  const buf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
  fillNoise(buf.data);
  return buf as unknown as AudioBuffer;
}
function engine(): { e: RVSoundEngine; ctx: FakeAudioContext; owner: object; node: Object3D } {
  const e = new RVSoundEngine(1);
  engines.push(e);
  e.activate(); e.setEnabled(true);
  const owner = {}; const node = new Object3D();
  e.setEventSources([{ owner, node }]);
  return { e, ctx: e.context as unknown as FakeAudioContext, owner, node };
}
function frame(e: RVSoundEngine, k = 1, paused = false): void {
  e.frame({ dt: 1 / 60, timeFactor: k, paused, listener: null });
}

describe('suspended audio', () => {
  it('drops fast and normal shots and skips custom decoding until running', async () => {
    const { e, ctx, owner, node } = engine();
    e.setEventSources([{ owner, node, clip: 'data:audio/wav;base64,AAAA' }]);
    ctx.state = 'suspended';
    for (const speed of [1, 100]) {
      e.setSimulationState(speed, false);
      e.playEventShot(owner, node, 'Beep', 1, 'Synth');
      e.playEventShot(owner, node, 'Custom', 1, 'Synth');
    }
    expect(e.activeOneShots()).toBe(0);
    expect(e.pendingOneShots).toBe(0);
    await ctx.resume();
    frame(e);
    expect(e.activeOneShots()).toBe(0);
  });
});

describe('finite event synth graphs (R1-11, R2-5)', () => {
  it.each(KINDS)('%s: true final stop < 0.35 s, every branch released on ended', (kind) => {
    const ctx = new FakeAudioContext();
    const buffer = noise(ctx);
    const dest = ctx.destination as unknown as AudioNode;
    const shot = playEventSound(kind, ctx as unknown as OneShotContext, dest, buffer, 1, 1, 1);
    const created = nodes(ctx);
    const srcs = sources(created);
    expect(srcs.length).toBeGreaterThan(0);
    expect(shot.end - 1).toBeGreaterThan(0);
    expect(shot.end - 1).toBeLessThan(0.35);
    expect(shot.end).toBe(Math.max(...srcs.map((s) => s.stopAt)));
    if (kind === 'Clack') expect(shot.end).toBeCloseTo(1.33, 8);
    if (kind === 'Cut') expect(ctx.biquadNodes.some((f) => f.type === 'bandpass')).toBe(true);
    for (const src of srcs.slice(0, -1)) src.end();
    expect((shot.out as unknown as FakeNode).disconnected).toBe(false);
    srcs[srcs.length - 1].end();
    released(created);
    expect(ctx.destination.disconnected).toBe(false);
  });

  it.each(KINDS)('%s: compression keeps pitch and disposal releases scheduled sources too', (kind) => {
    const ctx = new FakeAudioContext();
    const buf = noise(ctx);
    const full = playEventSound(kind, ctx as unknown as OneShotContext, ctx.destination as unknown as AudioNode, buf, 0, 1, 1);
    const pitch = ctx.oscillatorNodes.map((o) => o.frequency.value);
    full.dispose();
    const before = new Set(nodes(ctx));
    const fast = playEventSound(kind, ctx as unknown as OneShotContext, ctx.destination as unknown as AudioNode, buf, 0, 0.125, 1);
    const created = nodes(ctx).filter((n) => !before.has(n));
    expect(fast.end).toBeCloseTo(full.end * 0.125, 8);
    expect(created.filter((n) => n instanceof FakeOscillator).map((o) => o.frequency.value)).toEqual(pitch);
    fast.dispose(); fast.dispose();
    released(created);
  });

  it.each([44100, 48000])('finite output and transient levels for every kind at %s Hz', async (rate) => {
    for (const kind of KINDS) {
      const ctx = new OfflineAudioContext(1, Math.ceil(rate * 0.4), rate);
      const buffer = ctx.createBuffer(1, rate * 2, rate);
      fillNoise(buffer.getChannelData(0));
      const shot = playEventSound(kind, ctx, ctx.destination, buffer, 0, 1, 1);
      const out = (await ctx.startRendering()).getChannelData(0);
      let peak = 0; let sum = 0;
      expect(out.every(Number.isFinite), kind).toBe(true);
      for (const value of out) {
        peak = Math.max(peak, Math.abs(value)); sum += value * value;
      }
      const rms = Math.sqrt(sum / out.length);
      expect(peak, kind).toBeGreaterThan(0.01);
      expect(peak, kind).toBeLessThan(1);
      expect(rms, kind).toBeGreaterThan(0.001);
      expect(rms, kind).toBeLessThan(0.2);
      expect(shot.end).toBeLessThan(0.35);
      expect(out.slice(Math.ceil((shot.end + 0.001) * rate)).every((v) => v === 0), kind).toBe(true);
    }
  });

  it.each(['Valve', 'Clack'] as const)('%s preserves the reused drive waveform', async (kind) => {
    const render = async (event: boolean): Promise<Float32Array> => {
      const ctx = new OfflineAudioContext(1, 19200, 48000);
      const buf = ctx.createBuffer(1, 96000, 48000); fillNoise(buf.getChannelData(0));
      if (event) playEventSound(kind, ctx, ctx.destination, buf, 0, 1, 1);
      else if (kind === 'Valve') playValveTick(ctx, ctx.destination, buf, 0, 1, 1);
      else playEndStop(ctx, ctx.destination, buf, 'Hard', 0, 1, 1);
      return (await ctx.startRendering()).getChannelData(0);
    };
    const event = await render(true); const drive = await render(false);
    // Independent offline renders can sum the same branches with Float32 rounding differences.
    expect(event.length).toBe(drive.length);
    for (let i = 0; i < event.length; i++) {
      expect(Number.isFinite(event[i]) && Number.isFinite(drive[i]), `sample ${i}`).toBe(true);
      expect(Math.abs(event[i] - drive[i]), `sample ${i}`).toBeLessThanOrEqual(1e-6);
    }
  });
});

describe('component event one-shots (R1-5, R1-6, R1-9, R1-10)', () => {
  for (const kind of KINDS) {
    it.each([
      ['Auto', true, true], ['Auto', false, false], ['Synth', true, false], ['Synth', false, false],
    ] as [WebSoundEventRender, boolean, boolean][])('%s / clip=%s: ' + kind + ' sample=%s', async (render, present, sampled) => {
      setSoundClipLibraryLoader(() => Promise.resolve({ clips: present ? { [eventClipOf(kind)]: 'mem:event' } : {} }));
      setSoundClipFetcher(() => Promise.resolve(new ArrayBuffer(1)));
      FakeAudioContext.decoder = (_bytes, ctx) => Promise.resolve(new FakeBuffer(1, ctx.sampleRate * 0.1, ctx.sampleRate));
      const { e, ctx, owner, node } = engine();
      await flushMicrotasks(20);
      const before = new Set(nodes(ctx));
      const samplesBefore = audioStats.sampleOneShots;
      e.playEventShot(owner, node, kind, 0.5, render);
      expect(audioStats.sampleOneShots - samplesBefore).toBe(sampled ? 1 : 0);
      const created = nodes(ctx).filter((n) => !before.has(n));
      if (sampled) {
        const srcs = sources(created);
        expect(srcs).toHaveLength(1);
        const src = srcs[0] as FakeBufferSource;
        expect(src).toBeInstanceOf(FakeBufferSource);
        expect((src.buffer as FakeBuffer).duration).toBe(0.1);
        expect((src.connections[0] as { gain: { value: number } }).gain.value).toBe(0.5 * CLIP_CALIB[eventClipOf(kind)]);
      }
      for (const src of sources(created)) src.end();
      released(created);
    });
  }

  it('updates a moving parent before positioning and freezes that position while queued', () => {
    const { e, ctx, owner, node } = engine();
    const parent = new Object3D(); parent.add(node); node.position.x = 2;
    parent.position.x = 3;
    e.playEventShot(owner, node, 'Cut', 1, 'Synth');
    expect(ctx.pannerNodes.at(-1)!.positionX.value).toBe(5);
    frame(e, 8);
    for (let i = 0; i < MAX_ONE_SHOTS_PER_SECOND_FAST; i++) e.playEventShot(owner, node, 'Click', 1, 'Synth');
    parent.position.x = 10;
    e.playEventShot(owner, node, 'Beep', 1, 'Synth');
    expect(e.pendingOneShots).toBe(1);
    parent.position.x = 100;
    ctx.currentTime = 1.01; frame(e, 8);
    expect(e.pendingOneShots).toBe(0);
    expect(ctx.pannerNodes.at(-1)!.positionX.value).toBe(12);
  });

  it('owner cancellation stops active, evicted/fading and pending shots without cancelling another component', () => {
    const { e, ctx, owner, node } = engine();
    const other = {}; const otherNode = new Object3D();
    e.setEventSources([{ owner, node }, { owner: other, node: otherNode }]);
    const before = new Set(nodes(ctx));
    frame(e, 8);
    for (let i = 0; i < MAX_ONE_SHOTS_PER_SECOND_FAST + ONE_SHOT_QUEUE; i++) e.playEventShot(owner, node, 'Clack', 1, 'Synth');
    const owned = nodes(ctx).filter((n) => !before.has(n));
    e.playEventShot(other, otherNode, 'Beep', 1, 'Synth');
    e.cancelEventShots(owner);
    released(owned);
    expect(e.activeOneShots()).toBe(0);
    expect(e.pendingOneShots).toBe(1);
    ctx.currentTime = 1.01; frame(e, 8);
    expect(e.activeOneShots()).toBe(1);
    expect(e.pendingOneShots).toBe(0);
    e.cancelEventShots(owner); // repeated cleanup is harmless
    expect(e.activeOneShots()).toBe(1);
  });

  it('event list removal cancels samples as well as synthesis; drive list replacement preserves event shots', async () => {
    setSoundClipLibraryLoader(() => Promise.resolve({ clips: { 'event-beep': 'mem:beep' } }));
    setSoundClipFetcher(() => Promise.resolve(new ArrayBuffer(1)));
    FakeAudioContext.decoder = (_bytes, ctx) => Promise.resolve(new FakeBuffer(1, ctx.sampleRate / 10, ctx.sampleRate));
    const { e, ctx, owner, node } = engine();
    await flushMicrotasks(20);
    const before = new Set(nodes(ctx));
    e.playEventShot(owner, node, 'Beep', 1, 'Auto');
    e.playEventShot(owner, node, 'Cut', 1, 'Synth');
    e.setSources([]);
    expect(e.sources).toHaveLength(0); expect(e.eventSources).toHaveLength(1);
    expect(e.activeOneShots()).toBe(2);
    e.setEventSources([]);
    expect(e.activeOneShots()).toBe(0);
    released(nodes(ctx).filter((n) => !before.has(n)));
    const count = audioStats.oneShots;
    e.playEventShot(owner, node, 'Cut', 1, 'Synth');
    expect(audioStats.oneShots).toBe(count); // removed component cannot restart
  });

  it('shares drive/event slots and the fast queue, dropping oldest entries at overflow', () => {
    const { e, owner, node } = engine();
    const drive: SoundSourceView = { node, drive: { node, name: 'Drive', currentPosition: 0, TargetSpeed: 100,
      targetSpeed: 100, targetPosition: 100 }, cylinder: null, kind: 'Drive', variant: 'Medium', volume: 1, render: 'Synth' };
    e.setSources([drive]); frame(e, 8);
    const dropped = audioStats.droppedOneShots; const started = audioStats.oneShots;
    for (let i = 0; i < MAX_ONE_SHOTS_PER_SECOND_FAST; i++) {
      if (i % 2) e.onSoundEvent(0, SOUND_EVENT_MOTOR_START);
      else e.playEventShot(owner, node, 'Click', 1, 'Synth');
    }
    expect(audioStats.oneShots - started).toBe(MAX_ONE_SHOTS_PER_SECOND_FAST);
    expect(e.activeOneShots()).toBe(MAX_ONE_SHOTS);
    const panners = (e.context as unknown as FakeAudioContext).pannerNodes.length;
    for (let i = 0; i < ONE_SHOT_QUEUE + 2; i++) e.playEventShot(owner, node, 'Cut', 1, 'Synth');
    expect(e.pendingOneShots).toBe(ONE_SHOT_QUEUE);
    expect((e.context as unknown as FakeAudioContext).pannerNodes.length).toBe(panners);
    expect(audioStats.droppedOneShots - dropped).toBe(2);
  });

  it('ignores unregistered, disabled and paused events and frees all event nodes on dispose', () => {
    const { e, ctx, owner, node } = engine();
    const started = audioStats.oneShots;
    e.playEventShot({}, node, 'Click', 1, 'Synth');
    e.setEnabled(false); e.playEventShot(owner, node, 'Click', 1, 'Synth');
    e.setEnabled(true); frame(e, 1, true); e.playEventShot(owner, node, 'Click', 1, 'Synth');
    expect(audioStats.oneShots).toBe(started);
    frame(e);
    const before = new Set(nodes(ctx));
    e.playEventShot(owner, node, 'Clack', 1, 'Synth');
    e.dispose();
    released(nodes(ctx).filter((n) => !before.has(n)));
  });
});
