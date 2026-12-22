// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-sound-clips.ts — the recorded clip library of the drive sounds (plan-2280).
 *
 * LAZY: imported only by the audio engine (`rv-audio-engine.ts`), itself loaded on the
 * first sound activation (guard: rv-sound-lazy.node.test.ts). The library is reached
 * only through the dynamic `import('@rv-private/sound-clips')`: the public build resolves
 * the alias to the community stub (`soundClips = null`) and every Sound keeps the
 * synthesis (tier-boundary 5, 7).
 *
 * - **Ids:** generic per kind / variant / event — no clip is tied to a model.
 * - **Loading:** parallel fetch + `decodeAudioData`, ONE load per `AudioContext`, shared
 *   by every engine of the page. A clip that fails (fetch, decode) is missing; the set
 *   resolves when every clip settled, failures are logged once per load. A stalled
 *   request keeps the set pending — the engines go on synthesizing.
 * - **Release:** the cache entry of a context is dropped when the last holder closes it
 *   (`onAudioContextClosed`, plan-2280 R2-3); a fresh context loads again.
 * - **Policy:** ONE function decides sample vs. synthesis for loops, events and previews
 *   ({@link useSample}, plan-2280 R1-5).
 */

import type { WebSoundEventSound } from '../engine/rv-web-sound-event';
import { onAudioContextClosed } from '../rv-audio-context';
import type { ResolvedSoundKind, ResolvedSoundVariant, SoundRender } from '../engine/rv-sound';
import {
  SOUND_EVENT_END_STOP, SOUND_EVENT_MOTOR_BRAKE, SOUND_EVENT_MOTOR_START, SOUND_EVENT_VALVE_TICK,
} from './rv-sound-sampler';

/** Existing clip assets of the library: four loops, five one-shots. */
export const SOUND_CLIP_IDS = [
  'drive-small', 'drive-medium', 'drive-large', 'hydraulic',
  'drive-start', 'drive-stop', 'cylinder-hard', 'cylinder-cushioned', 'valve-exhaust',
] as const;

export type SoundClipId = typeof SOUND_CLIP_IDS[number];
/** Optional future event assets stay OUT of SoundClipId / the required asset inventory (R1-5). */
export type EventSoundClipId = `event-${Lowercase<WebSoundEventSound>}`;

/** What the private library module exports (`soundClips`): clip id → asset URL. */
export interface SoundClipLibrary {
  readonly clips: Partial<Readonly<Record<string, string>>>;
}

/** Decoded clips of one context. Empty = no library (public build) or nothing decodable. */
export type SoundClipSet = ReadonlyMap<SoundClipId | EventSoundClipId, AudioBuffer>;

/** Loop clip of a continuous voice; null = the kind has no loop (Cylinder slide stays synthesized, F4). */
export function loopClipOf(kind: ResolvedSoundKind, variant: ResolvedSoundVariant): SoundClipId | null {
  if (kind === 'Hydraulic') return 'hydraulic';
  if (kind !== 'Drive') return null;
  return variant === 'Small' ? 'drive-small' : variant === 'Large' ? 'drive-large' : 'drive-medium';
}

/** One-shot clip of a sampler event; null = stays synthesized (HYDRAULIC_TOCK, RELIEF; F3). */
export function oneShotClipOf(event: number, variant: ResolvedSoundVariant): SoundClipId | null {
  if (event === SOUND_EVENT_MOTOR_START) return 'drive-start';
  if (event === SOUND_EVENT_MOTOR_BRAKE) return 'drive-stop';
  if (event === SOUND_EVENT_END_STOP) return variant === 'Hard' ? 'cylinder-hard' : 'cylinder-cushioned';
  if (event === SOUND_EVENT_VALVE_TICK) return 'valve-exhaust';
  return null;
}

/** Reserved event IDs use the same loading and render policy as drive clips. */
export function eventClipOf(kind: WebSoundEventSound): EventSoundClipId {
  switch (kind) {
    case 'Cut': return 'event-cut';
    case 'Click': return 'event-click';
    case 'Clack': return 'event-clack';
    case 'Valve': return 'event-valve';
    case 'Beep': return 'event-beep';
    case 'Custom': return 'event-custom';
  }
}

/**
 * THE render policy (plan-2280 R1-5): play the recorded clip when `Render` is not `Synth`
 * and the clip is decoded; otherwise synthesize.
 */
export function useSample(render: SoundRender | undefined, clip: SoundClipId | EventSoundClipId | null, clips: SoundClipSet | null): boolean {
  return render !== 'Synth' && clip !== null && clips !== null && clips.has(clip);
}

// ─── Loading ─────────────────────────────────────────────────────────────

type LibraryLoader = () => Promise<SoundClipLibrary | null>;
type BytesFetcher = (url: string) => Promise<ArrayBuffer>;

const defaultLoader: LibraryLoader = () => import('@rv-private/sound-clips')
  .then((m) => (m.soundClips as SoundClipLibrary | null) ?? null);

const defaultFetcher: BytesFetcher = (url) => fetch(url).then((r) => {
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.arrayBuffer();
});

let _loader: LibraryLoader = defaultLoader;
let _fetcher: BytesFetcher = defaultFetcher;
const _cache = new Map<BaseAudioContext, Promise<SoundClipSet>>();

onAudioContextClosed((ctx) => { _cache.delete(ctx); });

/** TEST SEAM: replace the library import (null = the `@rv-private` module). */
export function setSoundClipLibraryLoader(loader: LibraryLoader | null): void {
  _loader = loader ?? defaultLoader;
}

/** TEST SEAM: replace the byte fetch (null = `fetch`). */
export function setSoundClipFetcher(fetcher: BytesFetcher | null): void {
  _fetcher = fetcher ?? defaultFetcher;
}

/** Contexts with a cached (pending or settled) clip load (tests). */
export function soundClipCacheSize(): number {
  return _cache.size;
}

function isClipId(id: string): id is SoundClipId | EventSoundClipId {
  return (SOUND_CLIP_IDS as readonly string[]).includes(id)
    || id === 'event-cut' || id === 'event-click' || id === 'event-clack' || id === 'event-valve' || id === 'event-beep';
}

async function loadAll(ctx: BaseAudioContext): Promise<SoundClipSet> {
  const out = new Map<SoundClipId | EventSoundClipId, AudioBuffer>();
  let lib: SoundClipLibrary | null;
  try {
    lib = await _loader();
  } catch (e) {
    console.warn('[Sound] clip library unavailable, sounds stay synthesized:', e);
    return out;
  }
  if (!lib || typeof ctx.decodeAudioData !== 'function') return out;
  const failed: string[] = [];
  const jobs: Promise<void>[] = [];
  for (const [id, url] of Object.entries(lib.clips)) {
    if (!isClipId(id) || typeof url !== 'string') continue;
    jobs.push(_fetcher(url)
      .then((bytes) => ctx.decodeAudioData(bytes))
      .then((buf) => { out.set(id, buf); }, () => { failed.push(id); }));
  }
  await Promise.all(jobs);
  if (failed.length > 0) console.warn(`[Sound] ${failed.length} sound clip(s) could not be loaded, synthesized instead: ${failed.sort().join(', ')}`);
  return out;
}

/**
 * The decoded clips of a context — one load per context, shared by every engine.
 * Never rejects: a missing library or failed clips give a smaller (possibly empty) set.
 */
export function loadSoundClips(ctx: BaseAudioContext): Promise<SoundClipSet> {
  let p = _cache.get(ctx);
  if (!p) {
    p = loadAll(ctx);
    _cache.set(ctx, p);
  }
  return p;
}
