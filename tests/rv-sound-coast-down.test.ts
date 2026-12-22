// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2283 F1/F2, R1-7: brake policy, old files and start-sound cancellation. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import {
  BRAKE_CLIP_MIN, BRAKE_CLIP_MOVE_FRACTION, RVSoundEngine, audioStats,
  getSharedAudioContext, setAudioContextFactory, type SoundSourceView,
} from '../src/core/audio/rv-audio-engine';
import { setSoundClipFetcher, setSoundClipLibraryLoader } from '../src/core/audio/rv-sound-clips';
import { SOUND_EVENT_MOTOR_BRAKE, SOUND_EVENT_MOTOR_START } from '../src/core/audio/rv-sound-sampler';
import { applySchema, getSchemaDefaults } from '../src/core/engine/rv-component-registry';
import { RVSound, type SoundCoastDown, type SoundDriveLike, type SoundRender } from '../src/core/engine/rv-sound';
import { FakeAudioContext, FakeBuffer, FakeGain, fakeAudioFactory, flushMicrotasks } from './helpers/fake-audio';

const DT = 1 / 60;
const CLIP_SECONDS = 3;
const MODES = ['Auto', 'Full', 'Off'] as const;
const engines: RVSoundEngine[] = [];
interface Source extends SoundSourceView { drive: SoundDriveLike; render: SoundRender }

beforeEach(() => {
  FakeAudioContext.reset();
  setAudioContextFactory(fakeAudioFactory());
  // Only event clips, so continuous voices cannot obscure the one-shot assertions.
  setSoundClipLibraryLoader(() => Promise.resolve({ clips: { 'drive-start': 'mem:start', 'drive-stop': 'mem:brake' } }));
  setSoundClipFetcher(() => Promise.resolve(new ArrayBuffer(1)));
  FakeAudioContext.decoder = (_bytes, ctx) => Promise.resolve(new FakeBuffer(1, ctx.sampleRate * CLIP_SECONDS, ctx.sampleRate));
});

afterEach(() => {
  for (const e of engines) e.dispose();
  engines.length = 0;
  setAudioContextFactory(null);
  FakeAudioContext.reset();
});

async function rig(coastDown?: SoundCoastDown, render: SoundRender = 'Auto') {
  const node = new Object3D();
  const drive: SoundDriveLike = { node, name: 'Motor', currentPosition: 0, TargetSpeed: 100, targetSpeed: 100, targetPosition: 100 };
  const source: Source = { node, drive, cylinder: null, kind: 'Drive', variant: 'Small', volume: 1, render, coastDown };
  const engine = new RVSoundEngine(1);
  engines.push(engine);
  engine.activate();
  engine.setEnabled(true);
  engine.setSources([source]);
  await flushMicrotasks(20);
  const ctx = getSharedAudioContext() as unknown as FakeAudioContext;
  expect(engine.clipsReady).toBe(true);
  const frames = (count: number, moving = false, k = 1): void => {
    for (let i = 0; i < count; i++) {
      if (moving) drive.currentPosition += drive.TargetSpeed * DT * k;
      ctx.currentTime += DT;
      engine.frame({ dt: DT, timeFactor: k, paused: false, listener: null });
    }
  };
  frames(1); // Prime the sampler at rest.
  return { engine, source, ctx, frames };
}

describe('Sound.CoastDown schema and compatibility', () => {
  it('declares Auto / Full / Off with default Auto and defaults old extras to Auto', () => {
    expect(RVSound.schema.CoastDown).toEqual({
      type: 'enum', enumMap: { Auto: 'Auto', Full: 'Full', Off: 'Off' }, default: 'Auto',
    });
    expect(getSchemaDefaults('Sound').CoastDown).toBe('Auto');
    const sound = new RVSound(new Object3D());
    applySchema(sound as unknown as Record<string, unknown>, RVSound.schema, { Kind: 'Drive' });
    expect(sound.CoastDown).toBe('Auto');
    expect(sound.coastDown).toBe('Auto');
    for (const mode of MODES) {
      applySchema(sound as unknown as Record<string, unknown>, RVSound.schema, { CoastDown: mode });
      expect(sound.CoastDown).toBe(mode);
      expect(sound.coastDown).toBe(mode);
    }
  });
});

describe('motor brake one-shots', () => {
  it.each([1, 2, 8])('Auto bounds the clip by the move, with the minimum, at time factor %i', async (k) => {
    const { engine, ctx, frames } = await rig('Auto');
    frames(1, false, k);
    for (const move of [0.02, 0.3, 20]) {
      engine.sampler.moveTime[0] = move;
      const now = ctx.currentTime;
      engine.onSoundEvent(0, SOUND_EVENT_MOTOR_BRAKE);
      const clip = ctx.bufferSourceNodes.at(-1)!;
      expect(clip.playbackRate.value).toBe(1);
      const expected = Math.min(CLIP_SECONDS, Math.max(BRAKE_CLIP_MIN, BRAKE_CLIP_MOVE_FRACTION * move)) / k;
      if (expected < CLIP_SECONDS) expect(clip.stopAt - now).toBeCloseTo(expected, 5);
      else expect(clip.stopped).toBe(false);
    }
  });

  it.each([1, 2, 8])('Full keeps the whole clip with normal time compression at factor %i', async (k) => {
    const { engine, ctx, frames } = await rig('Full');
    frames(1, false, k);
    engine.sampler.moveTime[0] = 0.02;
    const now = ctx.currentTime;
    engine.onSoundEvent(0, SOUND_EVENT_MOTOR_BRAKE);
    const clip = ctx.bufferSourceNodes.at(-1)!;
    expect(clip.playbackRate.value).toBe(1);
    if (k > 1) expect(clip.stopAt - now).toBeCloseTo(CLIP_SECONDS / k);
    else {
      expect(clip.stopped).toBe(false);
      expect((clip.connections[0] as FakeGain).gain.last('linearRamp')).toBeUndefined();
    }
  });

  it('an absent policy retains the bounded Auto behaviour', async () => {
    const { engine, ctx } = await rig();
    engine.sampler.moveTime[0] = 0.3;
    const now = ctx.currentTime;
    engine.onSoundEvent(0, SOUND_EVENT_MOTOR_BRAKE);
    expect(ctx.bufferSourceNodes.at(-1)!.stopAt - now).toBeCloseTo(0.15);
  });

  it.each(['Auto', 'Synth'] as const)('Off allocates no brake clip or synth nodes with Render %s', async (render) => {
    const { engine, ctx } = await rig('Off', render);
    const counters = { ...ctx.counters };
    const shots = audioStats.oneShots;
    const brakes = audioStats.byEvent[SOUND_EVENT_MOTOR_BRAKE];
    engine.onSoundEvent(0, SOUND_EVENT_MOTOR_BRAKE);
    expect(audioStats.oneShots).toBe(shots);
    expect(audioStats.byEvent[SOUND_EVENT_MOTOR_BRAKE]).toBe(brakes);
    expect(ctx.counters).toEqual(counters);
  });
});

describe('short moves end the running start sound independently of the brake policy (R1-7)', () => {
  for (const render of ['Auto', 'Synth'] as const) {
    it.each(MODES)('Render ' + render + ': %s ends the start sound on the sampled stop edge', async (mode) => {
      const { engine, ctx, frames } = await rig(mode, render);
      const brakes = audioStats.byEvent[SOUND_EVENT_MOTOR_BRAKE];
      const gains = ctx.gainNodes.length;
      frames(3, true); // 50 ms move, well inside both the clip and synth start sound.
      const start = ctx.bufferSourceNodes.at(-1)!;
      const out = ctx.gainNodes.slice(gains).find((g) => g.connections[0] === ctx.pannerNodes.at(-1))!;
      expect(out).toBeDefined();
      if (render === 'Auto') expect(start.stopped).toBe(false);
      frames(6); // Stop hysteresis confirms MOTOR_BRAKE while the start is still playing.
      const fade = out.gain.last('setTargetAtTime');
      expect(fade?.value).toBe(0);
      expect(fade!.time - start.startAt).toBeLessThan(0.18);
      if (render === 'Auto') expect(start.stopAt).toBeCloseTo(fade!.time + 0.05);
      expect(audioStats.byEvent[SOUND_EVENT_MOTOR_BRAKE] - brakes).toBe(mode === 'Off' ? 0 : 1);
    });
  }

  it.each(MODES)('%s ends a recorded start clip even when the brake switches to synthesis', async (mode) => {
    const { engine, source, ctx } = await rig(mode);
    engine.onSoundEvent(0, SOUND_EVENT_MOTOR_START);
    const start = ctx.bufferSourceNodes.at(-1)!;
    expect(start.stopped).toBe(false);
    source.render = 'Synth';
    ctx.currentTime += 0.05;
    engine.sampler.moveTime[0] = 0.05;
    const sampled = audioStats.sampleOneShots;
    const brakes = audioStats.byEvent[SOUND_EVENT_MOTOR_BRAKE];
    engine.onSoundEvent(0, SOUND_EVENT_MOTOR_BRAKE);
    expect(start.stopAt).toBeCloseTo(ctx.currentTime + 0.05);
    expect(audioStats.sampleOneShots).toBe(sampled);
    expect(audioStats.byEvent[SOUND_EVENT_MOTOR_BRAKE] - brakes).toBe(mode === 'Off' ? 0 : 1);
  });

  it.each(MODES)('preview carries %s into its source copy and brake behaviour', async (mode) => {
    const { engine, source, frames } = await rig(mode);
    engine.setEnabled(false);
    engine.preview(source);
    expect(engine.sources[0].coastDown).toBe(mode);
    const brakes = audioStats.byEvent[SOUND_EVENT_MOTOR_BRAKE];
    frames(94);
    expect(audioStats.byEvent[SOUND_EVENT_MOTOR_BRAKE] - brakes).toBe(mode === 'Off' ? 0 : 1);
  });
});
