// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2280 §9.1 / R1-9 / R2-3 — the recorded clip library: clip id mapping, the ONE
 * render policy, the rate / gain curves, the loader fallbacks and the per-context cache
 * (shared by two engines, released with the context, loaded again for a fresh one).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SOUND_CLIP_IDS, loadSoundClips, loopClipOf, oneShotClipOf, setSoundClipFetcher, setSoundClipLibraryLoader,
  soundClipCacheSize, useSample, type SoundClipId,
} from '../src/core/audio/rv-sound-clips';
import { CLIP_CALIB, hydraulicSampleRate, sampleGain, sampleRate } from '../src/core/audio/rv-sample-voices';
import {
  SOUND_EVENT_END_STOP, SOUND_EVENT_HYDRAULIC_TOCK, SOUND_EVENT_MOTOR_BRAKE, SOUND_EVENT_MOTOR_START,
  SOUND_EVENT_RELIEF, SOUND_EVENT_VALVE_TICK,
} from '../src/core/audio/rv-sound-sampler';
import { RVSoundEngine, setAudioContextFactory } from '../src/core/audio/rv-audio-engine';
import { acquireAudioContext, releaseAudioContext } from '../src/core/rv-audio-context';
import { soundClips as stubClips } from '../src/private-stubs/sound-clips';
import { FakeAudioContext, FakeBuffer, fakeAudioFactory, flushMicrotasks } from './helpers/fake-audio';

/** A fake library of every clip (or the given ids), fetched as bytes, decoded by the fake. */
function installLibrary(ids: readonly SoundClipId[] = SOUND_CLIP_IDS, failing: readonly string[] = []): { fetches: string[] } {
  const fetches: string[] = [];
  setSoundClipLibraryLoader(() => Promise.resolve({ clips: Object.fromEntries(ids.map((id) => [id, `mem:${id}`])) }));
  setSoundClipFetcher((url) => {
    fetches.push(url);
    return failing.includes(url) ? Promise.reject(new Error('404')) : Promise.resolve(new TextEncoder().encode(url).buffer as ArrayBuffer);
  });
  FakeAudioContext.decoder = (_bytes, ctx) => Promise.resolve(new FakeBuffer(1, ctx.sampleRate, ctx.sampleRate));
  return { fetches };
}

beforeEach(() => {
  FakeAudioContext.reset();
  setAudioContextFactory(fakeAudioFactory());
});

afterEach(() => {
  FakeAudioContext.reset();
  setAudioContextFactory(null);
  vi.restoreAllMocks();
});

describe('clip id mapping (plan-2280 9.1)', () => {
  it('maps every loop kind / variant', () => {
    expect(loopClipOf('Drive', 'Small')).toBe('drive-small');
    expect(loopClipOf('Drive', 'Medium')).toBe('drive-medium');
    expect(loopClipOf('Drive', 'Large')).toBe('drive-large');
    expect(loopClipOf('Hydraulic', 'Auto')).toBe('hydraulic');
    expect(loopClipOf('Cylinder', 'Hard')).toBeNull();
    expect(loopClipOf('Cylinder', 'Cushioned')).toBeNull();
  });

  it('maps every event; HYDRAULIC_TOCK and RELIEF stay synthesized', () => {
    expect(oneShotClipOf(SOUND_EVENT_MOTOR_START, 'Medium')).toBe('drive-start');
    expect(oneShotClipOf(SOUND_EVENT_MOTOR_BRAKE, 'Medium')).toBe('drive-stop');
    expect(oneShotClipOf(SOUND_EVENT_END_STOP, 'Hard')).toBe('cylinder-hard');
    expect(oneShotClipOf(SOUND_EVENT_END_STOP, 'Cushioned')).toBe('cylinder-cushioned');
    expect(oneShotClipOf(SOUND_EVENT_VALVE_TICK, 'Hard')).toBe('valve-exhaust');
    expect(oneShotClipOf(SOUND_EVENT_HYDRAULIC_TOCK, 'Auto')).toBeNull();
    expect(oneShotClipOf(SOUND_EVENT_RELIEF, 'Auto')).toBeNull();
  });

  it('every clip has a calibration', () => {
    for (const id of SOUND_CLIP_IDS) expect(CLIP_CALIB[id]).toBeGreaterThan(0);
  });
});

describe('the one render policy (R1-5)', () => {
  const clips = new Map([['drive-medium', {} as AudioBuffer]]) as ReadonlyMap<SoundClipId, AudioBuffer>;
  it('samples only when Render is not Synth and the clip is decoded', () => {
    expect(useSample('Auto', 'drive-medium', clips)).toBe(true);
    expect(useSample(undefined, 'drive-medium', clips)).toBe(true);
    expect(useSample('Synth', 'drive-medium', clips)).toBe(false);
    expect(useSample('Auto', 'drive-small', clips)).toBe(false);
    expect(useSample('Auto', null, clips)).toBe(false);
    expect(useSample('Auto', 'drive-medium', null)).toBe(false);
  });
});

describe('rate and gain curves (plan-2280 9.1, R1-9)', () => {
  it('rate: 0.5 at standstill, 1 at nominal speed, clamped at 1.5, monotonic', () => {
    expect(sampleRate(0)).toBe(0.5);
    expect(sampleRate(1)).toBe(1);
    expect(sampleRate(2)).toBe(1.5);
    expect(sampleRate(-1)).toBe(0.5);
    let last = 0;
    for (let v = 0; v <= 2.0001; v += 0.05) { const r = sampleRate(v); expect(r).toBeGreaterThanOrEqual(last); last = r; }
  });

  it('gain = volume · (0.2 + 0.8·min(vNorm, 1)) · calib, monotonic over 0..2', () => {
    expect(sampleGain(0.5, 1)).toBeCloseTo(0.6);
    expect(sampleGain(1, 1)).toBeCloseTo(1);
    expect(sampleGain(1.5, 1)).toBeCloseTo(1);
    expect(sampleGain(1, 0.5, 2)).toBeCloseTo(1);
    expect(sampleGain(1, 0)).toBe(0);
    let last = 0;
    for (let v = 0; v <= 2.0001; v += 0.05) { const g = sampleGain(v, 1); expect(g).toBeGreaterThanOrEqual(last); last = g; }
  });

  it('hydraulic rate follows the pump frequency ratio', () => {
    expect(hydraulicSampleRate(225)).toBeCloseTo(1);
    expect(hydraulicSampleRate(225 * 0.96)).toBeCloseTo(0.96);
    expect(hydraulicSampleRate(10_000)).toBe(1.5);
  });
});

describe('loader (plan-2280 9.1, R1-3, R2-3)', () => {
  it('the community stub is null → empty set, nothing fetched', async () => {
    expect(stubClips).toBeNull();
    setSoundClipLibraryLoader(() => Promise.resolve(stubClips));
    const fetcher = vi.fn();
    setSoundClipFetcher(fetcher);
    const ctx = acquireAudioContext();
    expect((await loadSoundClips(ctx)).size).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
    releaseAudioContext();
  });

  it('one clip fails to fetch → that clip is missing, the others decode, ONE warning', async () => {
    installLibrary(SOUND_CLIP_IDS, ['mem:drive-stop']);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = acquireAudioContext();
    const set = await loadSoundClips(ctx);
    expect(set.size).toBe(SOUND_CLIP_IDS.length - 1);
    expect(set.has('drive-stop')).toBe(false);
    expect(set.has('drive-start')).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('drive-stop');
    releaseAudioContext();
  });

  it('import rejection → empty set; decode rejection → clip missing', async () => {
    setSoundClipLibraryLoader(() => Promise.reject(new Error('chunk failed')));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let ctx = acquireAudioContext();
    expect((await loadSoundClips(ctx)).size).toBe(0);
    releaseAudioContext();
    installLibrary(['drive-medium']);
    FakeAudioContext.decoder = () => Promise.reject(new Error('EncodingError'));
    ctx = acquireAudioContext();
    expect((await loadSoundClips(ctx)).size).toBe(0);
    releaseAudioContext();
  });

  it('unknown ids in a library are ignored', async () => {
    setSoundClipLibraryLoader(() => Promise.resolve({ clips: { 'drive-medium': 'mem:a', 'not-a-clip': 'mem:b' } }));
    const fetches: string[] = [];
    setSoundClipFetcher((u) => { fetches.push(u); return Promise.resolve(new ArrayBuffer(4)); });
    FakeAudioContext.decoder = (_b, c) => Promise.resolve(new FakeBuffer(1, 10, c.sampleRate));
    const ctx = acquireAudioContext();
    expect([...(await loadSoundClips(ctx)).keys()]).toEqual(['drive-medium']);
    expect(fetches).toEqual(['mem:a']);
    releaseAudioContext();
  });

  it('two engines share ONE load; the final release clears the cache; a fresh context loads again (R2-3)', async () => {
    const { fetches } = installLibrary(['drive-medium', 'drive-start']);
    const a = new RVSoundEngine(); const b = new RVSoundEngine();
    a.activate(); b.activate();
    await flushMicrotasks(20);
    expect(fetches).toHaveLength(2);
    expect(soundClipCacheSize()).toBe(1);
    expect(a.clipsReady).toBe(true);
    expect(b.clipsReady).toBe(true);
    a.dispose();
    expect(soundClipCacheSize()).toBe(1);
    b.dispose();
    expect(soundClipCacheSize()).toBe(0);
    const c = new RVSoundEngine();
    c.activate();
    await flushMicrotasks(20);
    expect(fetches).toHaveLength(4);
    expect(c.clipsReady).toBe(true);
    c.dispose();
    expect(soundClipCacheSize()).toBe(0);
  });
});
