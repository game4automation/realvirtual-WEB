// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-sample-voices.ts — the recorded-clip side of the drive sounds (plan-2280 §2.4).
 *
 * LAZY, like the whole `src/core/audio/` folder. Pure mapping functions (speed → playback
 * rate / gain), the per-voice loop player and the clip one-shot. The engine
 * (`rv-audio-engine.ts`) decides per source whether a voice plays a loop from here or the
 * synthesis (`useSample` in `rv-sound-clips.ts`).
 *
 * - **Loop** (`SampleLoop`): one `AudioBufferSourceNode` (looping) → the voice's
 *   `sampleBus` gain → the voice mix / panner. A buffer source plays once, so a new one is
 *   created per (re)binding only — never per frame; it is stopped after the release fade.
 * - **Rate / gain:** motors play the clip as recorded at nominal speed (`vNorm` = 1), half
 *   rate at standstill, clamped to 0.5..1.5; the gain follows `0.2 + 0.8·min(vNorm, 1)`
 *   (plan-2280 R1-9). Level matching to the synthesis is a per-clip calibration
 *   ({@link CLIP_CALIB}), measured against the synthesized voices (rv-sound-level-offline test).
 * - **One-shot** (`playSampleOneShot`): at playback rate 1; above a time factor of 1 the
 *   clip is cut by a gain envelope — full until 0.6·d/k, linear to 0 at d/k, stopped there
 *   (plan-2280 R1-6). `onended` disconnects its nodes.
 */

import type { EventSoundClipId, SoundClipId } from './rv-sound-clips';

/** Lowest / highest playback rate of a motor loop. */
export const SAMPLE_RATE_MIN = 0.5;
export const SAMPLE_RATE_MAX = 1.5;
/** Level of a motor loop at standstill speed, relative to nominal speed. */
export const SAMPLE_GAIN_FLOOR = 0.2;
/** Pump frequency (Hz) of the hydraulic synthesis at which the hydraulic loop plays as recorded. */
export const HYDRAULIC_PUMP_BASE_HZ = 225;
/** Level of a clip one-shot until this fraction of its (time-compressed) length, then a linear fade. */
export const ONE_SHOT_HOLD = 0.6;

/**
 * Per-clip level calibration onto the synthesis (linear factor). The clips are normalised
 * at conversion (loops -20 dBFS RMS, one-shots -14 dBFS RMS, peak-limited); these factors
 * carry the synthesis' reference gain and variant levels, so a sampled source at equal
 * Volume sounds as loud as a synthesized one. Loops: measured at Volume 1, vNorm 1 on an
 * OfflineAudioContext (checked within 6 dB by rv-sound-level-offline.test.ts); the Hydraulic
 * factor applies to the pump level, not the voice. One-shots: matched on the RMS of the first
 * 0.3 s against the synthesized events (2026-11-06); the listening test may retune them.
 */
export const CLIP_CALIB: Readonly<Record<SoundClipId | EventSoundClipId, number>> = {
  'drive-small': 0.21,
  'drive-medium': 0.65,
  'drive-large': 0.78,
  'hydraulic': 10,
  'drive-start': 0.25,
  'drive-stop': 0.25,
  'cylinder-hard': 0.75,
  'cylinder-cushioned': 0.2,
  'valve-exhaust': 0.4,
  // Initial trims for future normalized event clips; retune against recordings when supplied.
  'event-cut': 0.4,
  'event-click': 0.4,
  'event-clack': 0.75,
  'event-valve': 0.4,
  'event-beep': 0.4,
  'event-custom': 1,
};

/** Playback rate of a motor loop at the normalised speed (1 = configured TargetSpeed). */
export function sampleRate(vNorm: number): number {
  const r = 0.5 + 0.5 * (vNorm > 0 ? vNorm : 0);
  return r < SAMPLE_RATE_MIN ? SAMPLE_RATE_MIN : r > SAMPLE_RATE_MAX ? SAMPLE_RATE_MAX : r;
}

/** Gain of a motor loop: `volume · (0.2 + 0.8·min(vNorm, 1)) · calib` (plan-2280 R1-9). */
export function sampleGain(vNorm: number, volume: number, calib = 1): number {
  const v = vNorm > 0 ? (vNorm < 1 ? vNorm : 1) : 0;
  const vol = volume > 0 ? (volume < 1 ? volume : 1) : 0;
  return vol * (SAMPLE_GAIN_FLOOR + (1 - SAMPLE_GAIN_FLOOR) * v) * calib;
}

/** Playback rate of the hydraulic loop from the synthesized pump frequency. */
export function hydraulicSampleRate(pumpFreqHz: number): number {
  const r = pumpFreqHz / HYDRAULIC_PUMP_BASE_HZ;
  return r < SAMPLE_RATE_MIN ? SAMPLE_RATE_MIN : r > SAMPLE_RATE_MAX ? SAMPLE_RATE_MAX : r;
}

/** Minimal Web Audio surface of the sample path (a real context or the test fake). */
export type SampleContext = Pick<BaseAudioContext, 'createBufferSource' | 'createGain' | 'currentTime'>;

/**
 * The loop player of one pool voice: owns at most one running buffer source, feeding the
 * voice's `sampleBus`. `start` replaces a running source.
 */
export class SampleLoop {
  private _src: AudioBufferSourceNode | null = null;
  /** Stopped sources still fading out (disconnected by `onended`, or by `dispose`). */
  private readonly _retiring = new Set<AudioBufferSourceNode>();
  /** Clip of the running source, null when silent. */
  clip: SoundClipId | null = null;

  constructor(private readonly ctx: SampleContext, readonly bus: GainNode) {}

  /** The running source (tests). */
  get source(): AudioBufferSourceNode | null { return this._src; }

  /** Start `buffer` looping at `rate`, from `offset` seconds into the clip. */
  start(clip: SoundClipId, buffer: AudioBuffer, rate: number, now: number, offset: number): AudioBufferSourceNode {
    this.stop(now);
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    src.playbackRate.value = rate;
    src.connect(this.bus);
    const d = buffer.duration > 0 ? buffer.duration : 1;
    src.start(now, ((offset % d) + d) % d);
    this._src = src;
    this.clip = clip;
    return src;
  }

  /** Stop and disconnect at once (engine disposal — no `onended` after the context closed). */
  dispose(): void {
    const src = this._src;
    this._src = null;
    this.clip = null;
    if (src) {
      src.onended = null;
      try { src.stop(); } catch { /* not started */ }
      src.disconnect();
    }
    for (const r of this._retiring) {
      r.onended = null;
      try { r.stop(); } catch { /* stopped */ }
      r.disconnect();
    }
    this._retiring.clear();
    this.bus.disconnect();
  }

  /** Stop the running source at `at` (after a release fade) and disconnect it when it ended. */
  stop(at: number): void {
    const src = this._src;
    if (!src) return;
    this._src = null;
    this.clip = null;
    const retiring = this._retiring;
    retiring.add(src);
    src.onended = () => { retiring.delete(src); src.disconnect(); };
    try { src.stop(at); } catch { retiring.delete(src); src.disconnect(); }
  }
}

/** A clip one-shot: output gain and end time like a synthesized one, plus its source for eviction. */
export interface SampleOneShot {
  readonly out: GainNode;
  readonly end: number;
  readonly src: AudioBufferSourceNode;
}

/**
 * Play a clip once into `dest` at `level`. Time factor `k` > 1 shortens it by the gain
 * envelope of plan-2280 R1-6 (no pitch change). `extra` (the shot's panner) is disconnected
 * with it when it ended.
 */
export function playSampleOneShot(ctx: SampleContext, dest: AudioNode, buffer: AudioBuffer, now: number, k: number,
  level: number, extra: AudioNode | null, onDone?: (shot: SampleOneShot) => void): SampleOneShot {
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.playbackRate.value = 1;
  const out = ctx.createGain();
  out.gain.value = level;
  src.connect(out).connect(dest);
  const d = buffer.duration;
  src.start(now);
  let end = now + d;
  if (k > 1) {
    const dk = d / k;
    end = now + dk;
    out.gain.setValueAtTime(level, now);
    out.gain.setValueAtTime(level, now + ONE_SHOT_HOLD * dk);
    out.gain.linearRampToValueAtTime(0, end);
  }
  const shot: SampleOneShot = { out, end, src };
  src.onended = () => { src.onended = null; src.disconnect(); out.disconnect(); extra?.disconnect(); onDone?.(shot); };
  if (k > 1) {
    try { src.stop(end); } catch { /* not scheduled */ }
  }
  return shot;
}

/** Stop and disconnect a clip one-shot at once (disposal). */
export function disposeSampleOneShot(shot: SampleOneShot): void {
  shot.src.onended = null;
  try { shot.src.stop(); } catch { /* already stopped */ }
  shot.src.disconnect();
  shot.out.disconnect();
}

/** Fade a running clip one-shot out (eviction / disposal) and stop it after the fade. */
export function stopSampleOneShot(shot: SampleOneShot, now: number, fade = 0.05): void {
  const g = shot.out.gain;
  g.cancelScheduledValues(now);
  g.setTargetAtTime(0, now, fade / 5);
  try { shot.src.stop(now + fade); } catch { /* already stopped */ }
}
