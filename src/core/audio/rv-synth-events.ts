// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Finite, positioned component event voices (plan-2283 F5, R1-11, R2-5). Lazy audio only. */
import type { WebSoundEventSound } from '../engine/rv-web-sound-event';
import { OneShotGraph, playEndStop, playValveTick, type OneShot, type OneShotContext } from './rv-synth-pneumatic';

/** Times in seconds, frequencies in Hz; time compression changes envelopes, never pitch. */
export function playEventSound(kind: WebSoundEventSound, ctx: OneShotContext, dest: AudioNode, noise: AudioBuffer,
  t0: number, scale: number, level: number, offset = 0): OneShot {
  if (kind === 'Valve') return playValveTick(ctx, dest, noise, t0, scale, level, offset);
  if (kind === 'Clack') return playEndStop(ctx, dest, noise, 'Hard', t0, scale, level, offset);

  const graph = new OneShotGraph(ctx, dest, level * 0.35);
  const tone = (hz: number, amplitude: number, seconds: number): void => {
    const src = ctx.createOscillator();
    src.type = 'sine';
    src.frequency.value = hz;
    const gain = ctx.createGain();
    envelope(gain.gain, amplitude, seconds);
    src.connect(gain).connect(graph.out);
    const end = t0 + seconds * scale;
    graph.track(src, end, gain);
    src.start(t0);
    src.stop(end);
  };
  const envelope = (param: AudioParam, amplitude: number, seconds: number): void => {
    param.value = 0;
    param.setValueAtTime(0, t0);
    param.linearRampToValueAtTime(amplitude, t0 + 0.001 * scale);
    param.exponentialRampToValueAtTime(0.00001, t0 + seconds * scale);
  };

  if (kind === 'Beep') {
    tone(1000, 0.5, 0.12);
  } else if (kind === 'Click') {
    tone(1800, 0.65, 0.018);
    tone(420, 0.35, 0.03);
  } else {
    // Knife contact: inharmonic metallic modes plus a short band-passed scrape.
    tone(2100, 0.55, 0.07);
    tone(3470, 0.3, 0.055);
    tone(190, 0.35, 0.09);
    const src = ctx.createBufferSource();
    src.buffer = noise;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 4500;
    filter.Q.value = 0.8;
    const gain = ctx.createGain();
    envelope(gain.gain, 0.8, 0.045);
    src.connect(filter).connect(gain).connect(graph.out);
    const end = t0 + 0.045 * scale;
    graph.track(src, end, filter, gain);
    src.start(t0, offset % Math.max(0.01, noise.duration - 0.045));
    src.stop(end);
  }
  return graph;
}
