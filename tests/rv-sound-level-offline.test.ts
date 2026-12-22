// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2280 R2-4 — loudness of the recorded clips against the synthesis, measured for real.
 *
 * The engine runs on an `OfflineAudioContext` (wrapped so the test owns `currentTime`): one
 * source at Volume 1 moving at its TargetSpeed (vNorm 1), rendered once synthesized
 * (`Render: Synth`) and once with the real converted clips of the private library. After a
 * 0.2 s settle the RMS of a 1 s window must agree within 6 dB per kind — Drive Small /
 * Medium / Large and Hydraulic. Skips without the private library (community build).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { Object3D, PerspectiveCamera } from 'three';
import { RVSoundEngine, setAudioContextFactory, type SoundSourceView } from '../src/core/audio/rv-audio-engine';
import { setSoundClipFetcher, setSoundClipLibraryLoader } from '../src/core/audio/rv-sound-clips';
import type { ResolvedSoundKind, ResolvedSoundVariant, SoundDriveLike, SoundRender } from '../src/core/engine/rv-sound';

const RATE = 48000;
const SETTLE = 0.2;
const WINDOW = 1.0;
const FRAME = 1 / 60;

/** The offline context behind a proxy whose clock the test advances while it schedules. */
function controlled(ctx: OfflineAudioContext): { ctx: AudioContext; setTime(t: number): void } {
  let t = 0;
  const proxy = new Proxy(ctx, {
    get(target, prop) {
      if (prop === 'currentTime') return t;
      if (prop === 'state') return 'running';
      if (prop === 'close' || prop === 'resume' || prop === 'suspend') return () => Promise.resolve();
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  return { ctx: proxy as unknown as AudioContext, setTime: (x) => { t = x; } };
}

async function renderRms(kind: ResolvedSoundKind, variant: ResolvedSoundVariant, render: SoundRender): Promise<{ rms: number; sampled: number }> {
  const offline = new OfflineAudioContext(2, Math.ceil(RATE * (SETTLE + WINDOW + 0.05)), RATE);
  const c = controlled(offline);
  setAudioContextFactory(() => c.ctx);
  const e = new RVSoundEngine();
  try {
    const node = new Object3D();
    node.name = 'LevelProbe';
    node.position.set(0, 0, -2);
    node.updateMatrixWorld(true);
    const drive: SoundDriveLike = { node, name: 'LevelProbe', currentPosition: 0, TargetSpeed: 100, targetSpeed: 100, targetPosition: 1e9 };
    const view: SoundSourceView = {
      node, drive, cylinder: null, kind, variant, volume: 1, render,
    };
    e.activate();
    e.setEnabled(true);
    e.setSources([view]);
    // No start edge: the loop alone is measured, not the start one-shot (sampler: no edges until standstill).
    e.notifyReset();
    if (render !== 'Synth') {
      for (let i = 0; i < 200 && !e.clipsReady; i++) await new Promise((r) => setTimeout(r, 10));
      expect(e.clipsReady).toBe(true);
    }
    const cam = new PerspectiveCamera();
    cam.updateMatrixWorld(true);
    let sampled = 0;
    for (let t = 0; t < SETTLE + WINDOW; t += FRAME) {
      c.setTime(t);
      drive.currentPosition += drive.TargetSpeed * FRAME;
      e.frame({ dt: FRAME, timeFactor: 1, paused: false, listener: cam });
      sampled = Math.max(sampled, e.sampledVoiceCount);
    }
    const buf = await offline.startRendering();
    const from = Math.floor(SETTLE * RATE);
    const to = Math.floor((SETTLE + WINDOW) * RATE);
    let sum = 0;
    for (let ch = 0; ch < buf.numberOfChannels; ch++) {
      const d = buf.getChannelData(ch);
      for (let i = from; i < to; i++) sum += d[i] * d[i];
    }
    return { rms: Math.sqrt(sum / ((to - from) * buf.numberOfChannels)), sampled };
  } finally {
    e.dispose();
    setAudioContextFactory(null);
  }
}

async function hasLibrary(): Promise<boolean> {
  const m = await import('@rv-private/sound-clips');
  return !!(m.soundClips as unknown);
}

afterEach(() => {
  setSoundClipLibraryLoader(null);
  setSoundClipFetcher(null);
});

describe('clip loudness vs synthesis (plan-2280 R2-4)', () => {
  const cases: [ResolvedSoundKind, ResolvedSoundVariant][] = [
    ['Drive', 'Small'], ['Drive', 'Medium'], ['Drive', 'Large'], ['Hydraulic', 'Auto'],
  ];
  it.each(cases)('%s %s: sample and synth RMS within 6 dB at Volume 1, vNorm 1', async (kind, variant, ) => {
    setSoundClipLibraryLoader(null);
    setSoundClipFetcher(null);
    if (!(await hasLibrary())) return; // community build: no clips to compare
    const synth = await renderRms(kind, variant, 'Synth');
    const sample = await renderRms(kind, variant, 'Auto');
    const db = 20 * Math.log10(sample.rms / synth.rms);
    console.log(`[level] ${kind} ${variant}: synth ${(20 * Math.log10(synth.rms)).toFixed(1)} dBFS, sample ${(20 * Math.log10(sample.rms)).toFixed(1)} dBFS, diff ${db.toFixed(1)} dB`);
    expect(synth.sampled).toBe(0);
    expect(sample.sampled).toBe(1);
    expect(synth.rms).toBeGreaterThan(1e-4);
    expect(Math.abs(db)).toBeLessThan(6);
  }, 30_000);
});
