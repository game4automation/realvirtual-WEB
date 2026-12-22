// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2280 §9.2 + review decisions R1-2..R1-7, R2-1, R2-2 — the recorded-clip path of the
 * audio engine on the fake Web Audio: loop voices and their bus isolation, the readiness
 * transition, the ONE render policy, clip one-shot timing, hydraulic pump swap, and that
 * nothing keeps playing after a model clear or a dispose.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, PerspectiveCamera } from 'three';
import {
  BRAKE_CLIP_MOVE_FRACTION, MAX_ONE_SHOTS, RVSoundEngine, VOICE_FADE, audioStats, getSharedAudioContext, setAudioContextFactory,
  type SoundSourceView,
} from '../src/core/audio/rv-audio-engine';
import {
  SOUND_CLIP_IDS, setSoundClipFetcher, setSoundClipLibraryLoader, type SoundClipId,
} from '../src/core/audio/rv-sound-clips';
import { ONE_SHOT_HOLD } from '../src/core/audio/rv-sample-voices';
import {
  SOUND_EVENT_END_STOP, SOUND_EVENT_HYDRAULIC_TOCK, SOUND_EVENT_MOTOR_BRAKE, SOUND_EVENT_MOTOR_START, SOUND_EVENT_VALVE_TICK,
} from '../src/core/audio/rv-sound-sampler';
import type { ResolvedSoundKind, ResolvedSoundVariant, SoundDriveLike, SoundRender } from '../src/core/engine/rv-sound';
import {
  FakeAudioContext, FakeBuffer, FakeBufferSource, FakeGain, fakeAudioFactory, flushMicrotasks,
} from './helpers/fake-audio';

const DT = 1 / 60;
const CLIP_SECONDS = 3; // differs from the 2 s synth noise buffer

interface Src extends SoundSourceView { drive: SoundDriveLike }
interface VoiceProbe {
  source: number; clip: SoundClipId | null;
  synthBus: FakeGain; pumpGate: FakeGain; mix: FakeGain; dA: FakeGain; gN1: FakeGain; gN2: FakeGain;
  loop: { bus: FakeGain; source: FakeBufferSource | null };
}

const engines: RVSoundEngine[] = [];
function engine(voices?: number): RVSoundEngine { const e = new RVSoundEngine(voices); engines.push(e); return e; }

function source(kind: ResolvedSoundKind, variant: ResolvedSoundVariant, render?: SoundRender, x = 1): Src {
  const node = new Object3D();
  node.position.set(x, 0, 0);
  node.updateMatrixWorld(true);
  const drive: SoundDriveLike = { node, name: `${kind}${x}`, currentPosition: 0, TargetSpeed: 100, targetSpeed: 100, targetPosition: 100 };
  const cylinder = kind === 'Drive' ? null : { MinPos: 0, MaxPos: 100 };
  return { node, drive, cylinder, kind, variant, volume: 1, render };
}

/** Clip library of the given ids; every decode is deferred until `release()` when `deferred`. */
function installLibrary(ids: readonly SoundClipId[] = SOUND_CLIP_IDS, opts: { deferred?: boolean; stall?: boolean } = {}): { release(): void } {
  const waiting: (() => void)[] = [];
  setSoundClipLibraryLoader(() => Promise.resolve({ clips: Object.fromEntries(ids.map((id) => [id, `mem:${id}`])) }));
  setSoundClipFetcher((url) => (opts.stall ? new Promise<ArrayBuffer>(() => {}) : Promise.resolve(new TextEncoder().encode(url).buffer as ArrayBuffer)));
  FakeAudioContext.decoder = (_bytes, ctx) => {
    const buf = new FakeBuffer(1, ctx.sampleRate * CLIP_SECONDS, ctx.sampleRate);
    if (!opts.deferred) return Promise.resolve(buf);
    return new Promise((res) => { waiting.push(() => res(buf)); });
  };
  return { release: () => { for (const w of waiting.splice(0)) w(); } };
}

function ctxOf(): FakeAudioContext { return getSharedAudioContext() as unknown as FakeAudioContext; }
function voices(e: RVSoundEngine): VoiceProbe[] { return e.voices as unknown as VoiceProbe[]; }
function camera(): PerspectiveCamera { const c = new PerspectiveCamera(); c.updateMatrixWorld(true); return c; }

/** Frames at `k`, moving every Drive / Hydraulic source at its TargetSpeed (sim time) when `move`. */
function run(e: RVSoundEngine, srcs: readonly Src[], seconds: number, opts: { k?: number; move?: boolean; paused?: boolean } = {}): void {
  const k = opts.k ?? 1;
  const ctx = ctxOf();
  const cam = camera();
  for (let t = 0; t < seconds; t += DT) {
    if (opts.move !== false && !opts.paused) {
      for (const s of srcs) {
        const d = s.drive;
        if (s.kind === 'Hydraulic') d.currentPosition = Math.min(d.targetPosition, d.currentPosition + d.TargetSpeed * DT * k);
        else d.currentPosition += d.TargetSpeed * DT * k;
      }
    }
    ctx.currentTime += DT;
    e.frame({ dt: DT, timeFactor: k, paused: !!opts.paused, listener: cam });
  }
}

async function activated(e: RVSoundEngine, srcs: readonly Src[]): Promise<FakeAudioContext> {
  e.activate();
  e.setEnabled(true);
  e.setSources(srcs);
  await flushMicrotasks(20);
  return ctxOf();
}

beforeEach(() => {
  FakeAudioContext.reset();
  setAudioContextFactory(fakeAudioFactory());
});

afterEach(() => {
  for (const e of engines) e.dispose();
  engines.length = 0;
  setAudioContextFactory(null);
  FakeAudioContext.reset();
  vi.restoreAllMocks();
});

describe('loop voices (plan-2280 9.2)', () => {
  it('Drive + clip + Auto → a looping buffer source on the voice sample bus, synth bus silent', async () => {
    installLibrary();
    const e = engine();
    const m = source('Drive', 'Medium');
    await activated(e, [m]);
    expect(e.clipsReady).toBe(true);
    run(e, [m], 0.6);
    const v = voices(e).find((x) => x.source >= 0)!;
    expect(v.clip).toBe('drive-medium');
    expect(e.sampledVoiceCount).toBe(1);
    const src = v.loop.source!;
    expect(src.loop).toBe(true);
    expect(src.started).toBe(true);
    expect(src.connections).toContain(v.loop.bus);
    expect(v.synthBus.gain.value).toBe(0);
    expect(v.loop.bus.gain.value).toBeGreaterThan(0.1);
    // vNorm ≈ 1 → the clip plays at about its recorded rate (pitch variation ±8 %).
    expect(src.playbackRate.value).toBeGreaterThan(0.85);
    expect(src.playbackRate.value).toBeLessThan(1.15);
  });

  it('rate follows the speed with the 1 % gate; standstill releases the voice and stops the source after the fade', async () => {
    installLibrary();
    const e = engine();
    const m = source('Drive', 'Small');
    const ctx = await activated(e, [m]);
    run(e, [m], 0.6);
    const v = voices(e).find((x) => x.source >= 0)!;
    const src = v.loop.source!;
    const rateAt1 = src.playbackRate.value;
    // Half speed → lower rate.
    for (let i = 0; i < 60; i++) { m.drive.currentPosition += 50 * DT; ctx.currentTime += DT; e.frame({ dt: DT, timeFactor: 1, paused: false, listener: camera() }); }
    expect(src.playbackRate.value).toBeLessThan(rateAt1 * 0.9);
    // Constant speed: no new sends beyond the 1 % gate.
    const calls = src.playbackRate.calls.length;
    for (let i = 0; i < 30; i++) { m.drive.currentPosition += 50 * DT; ctx.currentTime += DT; e.frame({ dt: DT, timeFactor: 1, paused: false, listener: camera() }); }
    expect(src.playbackRate.calls.length - calls).toBeLessThanOrEqual(2);
    // Standstill → released at the next reassignment, the loop stops after the fade.
    run(e, [m], 1.0, { move: false });
    expect(v.source).toBe(-1);
    expect(src.stopped).toBe(true);
    expect(src.stopAt).toBeGreaterThan(0);
    src.end();
    expect(src.disconnected).toBe(true);
  });

  it('Render Synth, or a missing clip → synthesis exactly as before, no buffer source', async () => {
    installLibrary(['drive-medium']);
    const e = engine();
    const synth = source('Drive', 'Medium', 'Synth', 1);
    const missing = source('Drive', 'Large', undefined, 2);
    const ctx = await activated(e, [synth, missing]);
    run(e, [synth, missing], 0.6);
    const bound = voices(e).filter((x) => x.source >= 0);
    expect(bound).toHaveLength(2);
    for (const v of bound) {
      expect(v.clip).toBeNull();
      expect(v.synthBus.gain.value).toBe(1);
      expect(v.loop.source).toBeNull();
    }
    // Only the synth noise sources exist (the start transients); no clip buffer was ever played.
    expect(ctx.bufferSourceNodes.filter((b) => (b.buffer as FakeBuffer | null)?.length === ctx.sampleRate * CLIP_SECONDS).length).toBe(0);
  });

  it('pause freezes a clip voice through the pause bus like a synth voice', async () => {
    installLibrary();
    const e = engine();
    const m = source('Drive', 'Medium');
    const ctx = await activated(e, [m]);
    run(e, [m], 0.6);
    const v = voices(e).find((x) => x.source >= 0)!;
    const sends = v.loop.source!.playbackRate.calls.length;
    run(e, [m], 0.5, { paused: true });
    const bus = (e as unknown as { _pause: FakeGain })._pause;
    expect(bus.gain.last('linearRamp')!.value).toBe(0);
    expect(v.loop.source!.playbackRate.calls.length).toBe(sends); // parameters freeze
    expect(v.source).toBeGreaterThanOrEqual(0);
    void ctx;
  });
});

describe('bus isolation on reassignment (R1-4)', () => {
  it('one voice: Hydraulic(synth) → Drive(sample) → Cylinder(synth) leaves no residual', async () => {
    installLibrary(SOUND_CLIP_IDS.filter((id) => id !== 'hydraulic'));
    const e = engine(1);
    const h = source('Hydraulic', 'Auto');
    await activated(e, [h]);
    run(e, [h], 0.4);
    const v = voices(e)[0];
    expect(v.source).toBe(0);
    expect(v.clip).toBeNull();
    expect(v.synthBus.gain.value).toBe(1);
    expect(v.pumpGate.gain.value).toBe(1);

    const d = source('Drive', 'Medium');
    e.setSources([d]);
    run(e, [d], 0.4);
    expect(v.clip).toBe('drive-medium');
    expect(v.synthBus.gain.value).toBe(0);
    const loopSrc = v.loop.source!;
    expect(loopSrc.started).toBe(true);

    const c = source('Cylinder', 'Hard');
    e.setSources([c]);
    expect(loopSrc.stopped).toBe(true); // released immediately by the new list
    // Drive the cylinder through a stroke so it wants a voice.
    for (let i = 0; i < 30; i++) { c.drive.currentPosition = Math.min(100, c.drive.currentPosition + 200 * DT); ctxOf().currentTime += DT; e.frame({ dt: DT, timeFactor: 1, paused: false, listener: camera() }); }
    expect(v.source).toBe(0);
    expect(v.clip).toBeNull();
    expect(v.synthBus.gain.value).toBe(1);
    expect(v.pumpGate.gain.value).toBe(1);
    expect(v.loop.bus.gain.value).toBe(0);
    expect(v.loop.source).toBeNull();
  });
});

describe('readiness transition (R1-3)', () => {
  it('deferred decode: synthesis first, then rebound to the clip at the next reassignment with a fade', async () => {
    const lib = installLibrary(SOUND_CLIP_IDS, { deferred: true });
    const e = engine();
    const m = source('Drive', 'Medium');
    await activated(e, [m]);
    run(e, [m], 0.6);
    expect(e.clipsReady).toBe(false);
    const first = voices(e).find((x) => x.source >= 0)!;
    expect(first.clip).toBeNull();
    lib.release();
    await flushMicrotasks(20);
    expect(e.clipsReady).toBe(true);
    const ctx = ctxOf();
    run(e, [m], 0.3);
    // The synth voice faded out (released with the fade, not cut) and a clip voice took over.
    const fade = first.mix.gain.calls.filter((c) => c.method === 'setTargetAtTime' && c.value === 0);
    expect(fade.length).toBeGreaterThan(0);
    run(e, [m], 0.3);
    const now = voices(e).find((x) => x.source >= 0)!;
    expect(now.clip).toBe('drive-medium');
    expect(e.sampledVoiceCount).toBe(1);
    void ctx;
  });

  it('import rejection, decode rejection and a stalled request all keep the synthesis', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const mode of ['import', 'decode', 'stall'] as const) {
      FakeAudioContext.reset();
      setAudioContextFactory(fakeAudioFactory());
      if (mode === 'import') setSoundClipLibraryLoader(() => Promise.reject(new Error('chunk')));
      else if (mode === 'decode') { installLibrary(); FakeAudioContext.decoder = () => Promise.reject(new Error('EncodingError')); }
      else installLibrary(SOUND_CLIP_IDS, { stall: true });
      const e = engine();
      const m = source('Drive', 'Medium');
      await activated(e, [m]);
      run(e, [m], 1.0);
      expect(e.clipsReady, mode).toBe(false);
      const v = voices(e).find((x) => x.source >= 0)!;
      expect(v.clip, mode).toBeNull();
      expect(v.synthBus.gain.value, mode).toBe(1);
      e.dispose();
    }
  });

  it('a live Render edit rebinds at the next reassignment', async () => {
    installLibrary();
    const e = engine();
    const m: Src & { render: SoundRender } = { ...source('Drive', 'Medium'), render: 'Auto' };
    await activated(e, [m]);
    run(e, [m], 0.6);
    expect(e.sampledVoiceCount).toBe(1);
    m.render = 'Synth';
    run(e, [m], 0.6);
    expect(e.sampledVoiceCount).toBe(0);
    expect(voices(e).find((x) => x.source >= 0)!.clip).toBeNull();
  });
});

describe('one-shots (F3, R1-5, R1-6)', () => {
  it('MOTOR_START with a clip → a clip one-shot through a panner, counted in the one-shot slots', async () => {
    installLibrary();
    const e = engine();
    const m = source('Drive', 'Medium');
    const ctx = await activated(e, [m]);
    run(e, [m], 0.1, { move: false });
    const before = audioStats.sampleOneShots;
    const panners = ctx.counters.panners;
    e.onSoundEvent(0, SOUND_EVENT_MOTOR_START);
    expect(audioStats.sampleOneShots - before).toBe(1);
    expect(ctx.counters.panners).toBe(panners + 1);
    expect(e.activeOneShots()).toBe(1);
    const src = ctx.bufferSourceNodes[ctx.bufferSourceNodes.length - 1];
    expect(src.loop).toBe(false);
    expect(src.playbackRate.value).toBe(1);
    // HYDRAULIC_TOCK stays synthesized.
    const h = audioStats.sampleOneShots;
    e.onSoundEvent(0, SOUND_EVENT_HYDRAULIC_TOCK);
    expect(audioStats.sampleOneShots).toBe(h);
  });

  it('Render Synth with available event clips plays synthesized events', async () => {
    installLibrary();
    const e = engine();
    const c = source('Cylinder', 'Hard', 'Synth');
    await activated(e, [c]);
    run(e, [c], 0.1, { move: false });
    const before = audioStats.sampleOneShots;
    const total = audioStats.oneShots;
    e.onSoundEvent(0, SOUND_EVENT_END_STOP);
    e.onSoundEvent(0, SOUND_EVENT_VALVE_TICK);
    expect(audioStats.sampleOneShots).toBe(before);
    expect(audioStats.oneShots - total).toBe(2);
  });

  it.each([1, 2, 8])('clip one-shot at k = %i: rate 1, envelope 0.6·d/k → 0 at d/k, stop at d/k', async (k) => {
    installLibrary();
    const e = engine();
    const c = source('Cylinder', 'Cushioned');
    const ctx = await activated(e, [c]);
    run(e, [c], 0.1, { move: false, k });
    const t0 = ctx.currentTime;
    e.onSoundEvent(0, SOUND_EVENT_END_STOP);
    if (k > 4) run(e, [c], 0.05, { move: false, k }); // queued above the fast factor, drained by a frame
    const src = ctx.bufferSourceNodes[ctx.bufferSourceNodes.length - 1];
    expect(src.playbackRate.value).toBe(1);
    expect(src.started).toBe(true);
    const out = src.connections[0] as FakeGain;
    const start = src.startAt;
    if (k === 1) {
      expect(src.stopped).toBe(false); // plays out naturally
    } else {
      const dk = CLIP_SECONDS / k;
      expect(src.stopAt).toBeCloseTo(start + dk);
      const hold = out.gain.calls.filter((x) => x.method === 'setValueAtTime');
      expect(hold[hold.length - 1].time).toBeCloseTo(start + ONE_SHOT_HOLD * dk);
      const ramp = out.gain.last('linearRamp')!;
      expect(ramp.value).toBe(0);
      expect(ramp.time).toBeCloseTo(start + dk);
    }
    expect(start).toBeGreaterThanOrEqual(t0);
    src.end();
    expect(src.disconnected).toBe(true);
    expect(out.disconnected).toBe(true);
  });

  it('a brake after a short move ends the start clip and bounds the spin-down by the move; a long run keeps it', async () => {
    installLibrary();
    const e = engine();
    const m = source('Drive', 'Small');
    const ctx = await activated(e, [m]);
    run(e, [m], 0.1, { move: false });
    e.onSoundEvent(0, SOUND_EVENT_MOTOR_START);
    const start = ctx.bufferSourceNodes[ctx.bufferSourceNodes.length - 1];
    ctx.currentTime += 0.3;
    e.sampler.moveTime[0] = 0.3; // the sampler measured a 0.3 s move (simulation time)
    e.onSoundEvent(0, SOUND_EVENT_MOTOR_BRAKE);
    expect(start.stopped).toBe(true);
    const brake = ctx.bufferSourceNodes[ctx.bufferSourceNodes.length - 1];
    const out = brake.connections[0] as FakeGain;
    const end = out.gain.last('linearRamp')!;
    expect(end.value).toBe(0);
    expect(end.time - ctx.currentTime).toBeCloseTo(BRAKE_CLIP_MOVE_FRACTION * 0.3, 5);
    // A conveyor that ran 10 s: the whole clip, no envelope.
    e.onSoundEvent(0, SOUND_EVENT_MOTOR_START);
    ctx.currentTime += 10;
    e.sampler.moveTime[0] = 10;
    e.onSoundEvent(0, SOUND_EVENT_MOTOR_BRAKE);
    const long = ctx.bufferSourceNodes[ctx.bufferSourceNodes.length - 1];
    expect((long.connections[0] as FakeGain).gain.last('linearRamp')).toBeUndefined();
  });

  it('a brake ends only the start clip of its OWN source, also after the source list was reordered', async () => {
    installLibrary();
    const e = engine();
    const a = source('Drive', 'Small', undefined, 1);
    const b = source('Drive', 'Small', undefined, 2);
    const ctx = await activated(e, [a, b]);
    run(e, [a, b], 0.1, { move: false });
    e.onSoundEvent(0, SOUND_EVENT_MOTOR_START); // a
    const startA = ctx.bufferSourceNodes[ctx.bufferSourceNodes.length - 1];
    e.setSources([b, a]);
    e.onSoundEvent(0, SOUND_EVENT_MOTOR_START); // b, now at index 0
    e.sampler.moveTime[0] = 0.3;
    e.onSoundEvent(0, SOUND_EVENT_MOTOR_BRAKE);
    expect(startA.stopped).toBe(false);
  });

  it('the brake length is measured in simulation time: pauses do not count', async () => {
    installLibrary();
    const e = engine();
    const m = source('Drive', 'Small');
    const ctx = await activated(e, [m]);
    run(e, [m], 0.1, { move: false });
    run(e, [m], 0.3); // moves 0.3 s
    run(e, [m], 10, { paused: true });
    expect(e.sampler.moveTime[0]).toBeLessThan(0.5);
    void ctx;
  });

  it('slot eviction fades and stops the oldest clip one-shot', async () => {
    installLibrary();
    const e = engine();
    const c = source('Cylinder', 'Hard');
    const ctx = await activated(e, [c]);
    run(e, [c], 0.1, { move: false });
    e.onSoundEvent(0, SOUND_EVENT_END_STOP);
    const first = ctx.bufferSourceNodes[ctx.bufferSourceNodes.length - 1];
    for (let i = 0; i < MAX_ONE_SHOTS; i++) { ctx.currentTime += 0.01; e.onSoundEvent(0, SOUND_EVENT_VALVE_TICK); }
    expect(first.stopped).toBe(true);
    const out = first.connections[0] as FakeGain;
    expect(out.gain.last('setTargetAtTime')!.value).toBe(0);
    expect(e.activeOneShots()).toBeLessThanOrEqual(MAX_ONE_SHOTS);
  });

  it('rate limit at k = 8 drains clip one-shots like synth ones', async () => {
    installLibrary();
    const e = engine();
    const c = source('Cylinder', 'Hard');
    const ctx = await activated(e, [c]);
    run(e, [c], 0.1, { move: false, k: 8 });
    const before = audioStats.sampleOneShots;
    for (let i = 0; i < 14; i++) { ctx.currentTime += 0.01; e.onSoundEvent(0, SOUND_EVENT_VALVE_TICK); }
    expect(audioStats.sampleOneShots - before).toBe(10);
    expect(e.pendingOneShots).toBe(4);
    run(e, [c], 1.2, { move: false, k: 8 });
    expect(e.pendingOneShots).toBe(0);
    expect(audioStats.sampleOneShots - before).toBe(14);
  });
});

describe('hydraulic pump swap (R1-7, R2-2)', () => {
  it('moving: pump clip on the sample bus, pump oscillator gated AFTER its ripple, ripple depth 0, flow still synthesized', async () => {
    installLibrary();
    const e = engine();
    const h = source('Hydraulic', 'Auto');
    await activated(e, [h]);
    h.drive.targetPosition = 1000;
    run(e, [h], 0.6);
    const v = voices(e).find((x) => x.source >= 0)!;
    expect(v.clip).toBe('hydraulic');
    expect(v.synthBus.gain.value).toBe(1);
    expect(v.pumpGate.gain.value).toBe(0);
    expect(v.dA.gain.value).toBe(0);
    expect(v.loop.bus.gain.value).toBeGreaterThan(0);
    expect(v.gN1.gain.value).toBeGreaterThan(0); // flow noise
    // The pump oscillator path ends in the gate: gA → pumpGate → synthBus.
    const gA = (v as unknown as { gA: FakeGain }).gA;
    expect(gA.connections).toEqual([v.pumpGate]);
    expect(v.pumpGate.connections).toEqual([v.synthBus]);
  });

  it('relief at the target stop is still synthesized; pause and reset keep the gate', async () => {
    installLibrary();
    const e = engine();
    const h = source('Hydraulic', 'Auto');
    await activated(e, [h]);
    run(e, [h], 1.6); // reaches 100 after 1 s, relief follows
    const v = voices(e).find((x) => x.source >= 0);
    expect(v).toBeDefined();
    expect(v!.clip).toBe('hydraulic');
    expect(v!.gN2.gain.value).toBeGreaterThan(0); // relief noise
    expect(v!.pumpGate.gain.value).toBe(0);
    run(e, [h], 0.3, { paused: true });
    expect(v!.pumpGate.gain.value).toBe(0);
    e.notifyReset();
    run(e, [h], 0.3, { move: false });
    expect(v!.pumpGate.gain.value === 0 || v!.source === -1).toBe(true);
  });

  it('a synth-bound Hydraulic voice keeps pump gate and ripple', async () => {
    installLibrary(['drive-medium']);
    const e = engine();
    const h = source('Hydraulic', 'Auto');
    await activated(e, [h]);
    h.drive.targetPosition = 1000;
    run(e, [h], 0.6);
    const v = voices(e).find((x) => x.source >= 0)!;
    expect(v.clip).toBeNull();
    expect(v.pumpGate.gain.value).toBe(1);
    expect(v.dA.gain.value).toBeGreaterThan(0);
  });
});

describe('ownership: clear, dispose, two viewers (R1-2, R2-1)', () => {
  it('delayed load + model clear: nothing plays, the late load is used by the next model only', async () => {
    const lib = installLibrary(SOUND_CLIP_IDS, { deferred: true });
    const e = engine();
    const m = source('Drive', 'Medium');
    await activated(e, [m]);
    run(e, [m], 0.6);
    e.setSources([]);
    lib.release();
    await flushMicrotasks(20);
    run(e, [], 0.6);
    expect(voices(e).every((v) => v.source === -1 && v.loop.source === null)).toBe(true);
    const m2 = source('Drive', 'Medium', undefined, 3);
    e.setSources([m2]);
    run(e, [m2], 0.6);
    expect(e.sampledVoiceCount).toBe(1);
  });

  it('delayed load + engine dispose: the late load is dropped, no source is created', async () => {
    const lib = installLibrary(SOUND_CLIP_IDS, { deferred: true });
    const e = engine();
    const m = source('Drive', 'Medium');
    const ctx = await activated(e, [m]);
    run(e, [m], 0.6);
    const sources = ctx.bufferSourceNodes.length;
    e.dispose();
    lib.release();
    await flushMicrotasks(20);
    expect(e.clipsReady).toBe(false);
    expect(ctx.bufferSourceNodes.length).toBe(sources);
    expect(ctx.bufferSourceNodes.filter((b) => (b.buffer as FakeBuffer | null)?.length === ctx.sampleRate * CLIP_SECONDS).length).toBe(0);
  });

  it('dispose stops and disconnects every clip loop and clip one-shot', async () => {
    installLibrary();
    const e = engine();
    const m = source('Drive', 'Medium');
    const ctx = await activated(e, [m]);
    run(e, [m], 0.6);
    e.onSoundEvent(0, SOUND_EVENT_MOTOR_START);
    const clipSources = ctx.bufferSourceNodes.filter((b) => b.started && (b.buffer as FakeBuffer | null)?.length === ctx.sampleRate * CLIP_SECONDS);
    expect(clipSources.length).toBeGreaterThanOrEqual(2);
    e.dispose();
    for (const b of clipSources) { expect(b.stopped).toBe(true); expect(b.disconnected).toBe(true); }
  });

  it('two viewers: one disposes, the other keeps playing its clip loop', async () => {
    installLibrary();
    const a = engine(); const b = engine();
    const ma = source('Drive', 'Medium', undefined, 1);
    const mb = source('Drive', 'Small', undefined, 2);
    await activated(a, [ma]);
    await activated(b, [mb]);
    run(a, [ma], 0.6);
    run(b, [mb], 0.6);
    const vb = voices(b).find((x) => x.source >= 0)!;
    const srcB = vb.loop.source!;
    a.dispose();
    run(b, [mb], 0.6);
    expect(srcB.stopped).toBe(false);
    expect(vb.clip).toBe('drive-small');
    expect(ctxOf().state).not.toBe('closed');
  });

  it('model clear during a sampled preview cancels it: no preview, no voice, no event survives (R2-1)', async () => {
    installLibrary();
    const e = engine();
    const m = source('Drive', 'Medium');
    await activated(e, [m]);
    e.setEnabled(false);
    e.preview(m);
    expect(e.previewing).toBe(true);
    const cam = camera();
    const ctx = ctxOf();
    for (let i = 0; i < 40; i++) { ctx.currentTime += DT; e.frame({ dt: DT, timeFactor: 1, paused: false, listener: cam }); }
    expect(e.sampledVoiceCount).toBe(1);
    e.setSources([]);
    expect(e.previewing).toBe(false);
    const oneShots = audioStats.oneShots;
    for (let i = 0; i < 60; i++) { ctx.currentTime += DT; e.frame({ dt: DT, timeFactor: 1, paused: false, listener: cam }); }
    await flushMicrotasks(20);
    expect(e.previewing).toBe(false);
    expect(voices(e).every((v) => v.source === -1 && v.loop.source === null)).toBe(true);
    expect(audioStats.oneShots).toBe(oneShots);
    expect(e.activeOneShots()).toBe(0);
    // A preview asked for after the clear (pending activation) is refused.
    e.preview(m);
    expect(e.previewing).toBe(false);
  });

  it('a preview honours Render, and one started before the clips are ready stays synthesized (R1-3, R1-5)', async () => {
    const lib = installLibrary(SOUND_CLIP_IDS, { deferred: true });
    const e = engine();
    const m = source('Drive', 'Medium');
    await activated(e, [m]);
    e.setEnabled(false);
    e.preview(m);
    lib.release();
    await flushMicrotasks(20);
    expect(e.clipsReady).toBe(true);
    const cam = camera();
    const ctx = ctxOf();
    for (let i = 0; i < 60; i++) { ctx.currentTime += DT; e.frame({ dt: DT, timeFactor: 1, paused: false, listener: cam }); }
    expect(e.sampledVoiceCount).toBe(0);
    for (let i = 0; i < 120; i++) { ctx.currentTime += DT; e.frame({ dt: DT, timeFactor: 1, paused: false, listener: cam }); }
    expect(e.previewing).toBe(false);
    // Ready now: Auto previews sampled, Synth previews synthesized.
    e.preview(m);
    for (let i = 0; i < 40; i++) { ctx.currentTime += DT; e.frame({ dt: DT, timeFactor: 1, paused: false, listener: cam }); }
    expect(e.sampledVoiceCount).toBe(1);
    for (let i = 0; i < 120; i++) { ctx.currentTime += DT; e.frame({ dt: DT, timeFactor: 1, paused: false, listener: cam }); }
    const s: Src = { ...m, render: 'Synth' };
    e.setSources([s]);
    e.preview(s);
    for (let i = 0; i < 40; i++) { ctx.currentTime += DT; e.frame({ dt: DT, timeFactor: 1, paused: false, listener: cam }); }
    expect(e.previewing).toBe(true);
    expect(e.sampledVoiceCount).toBe(0);
  });
});

describe('fades', () => {
  it('a released clip voice stops its loop at the end of the fade', async () => {
    installLibrary();
    const e = engine();
    const m = source('Drive', 'Medium');
    const ctx = await activated(e, [m]);
    run(e, [m], 0.6);
    const v = voices(e).find((x) => x.source >= 0)!;
    const src = v.loop.source!;
    run(e, [m], 1.0, { move: false });
    expect(src.stopped).toBe(true);
    expect(src.stopAt).toBeGreaterThan(0);
    // stopAt = release time + VOICE_FADE: never before the fade is over.
    const releaseCall = v.mix.gain.calls.filter((c) => c.method === 'setTargetAtTime' && c.value === 0).pop()!;
    expect(src.stopAt).toBeCloseTo(releaseCall.time + VOICE_FADE);
    void ctx;
  });
});
