// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2280 R1-8 / R1-10 — the recorded clip library across the tier boundary.
 *
 * - Community path (tier-boundary 5): without the private tree `@rv-private` aliases to
 *   `src/private-stubs/`, whose `sound-clips` exports `soundClips = null`.
 * - Public dist (tier-boundary 4, 5): `precheck-community.mjs` fails on any clip WAV in
 *   the community build output (`findSoundClipLeaks`).
 * - Private library (skips without the private sibling): every clip id has a WAV and an
 *   import, the files are mono 24 kHz 16 bit PCM, every loop is seamless (first / last
 *   10 ms RMS within 3 dB, boundary sample step below 0.05 FS), and the tier manifest
 *   resolves `src/sound-clips/**` to commercial (tier-boundary 1: by its default — an
 *   explicit commercial rule would leak into every delivered manifest, see
 *   tier-classification.node.test.ts; new paths are accepted at delivery, rule 2).
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SOUND_CLIP_IDS } from '../src/core/audio/rv-sound-clips';
import { soundClips as stubClips } from '../src/private-stubs/sound-clips';
import { HAS_PRIVATE, PRIVATE_SRC, REPO_ROOT as ROOT } from './helpers/static-import-graph';
import { SOUND_CLIP_IDS as LEAK_IDS, findSoundClipLeaks } from '../scripts/_sound-clip-leak.mjs';
import { loadTierManifest, resolveTier } from '../scripts/_workspace-lib.mjs';

const LOOPS = ['drive-small', 'drive-medium', 'drive-large', 'hydraulic'];

interface Wav { channels: number; rate: number; bits: number; samples: Float32Array }

function readWav(file: string): Wav {
  const b = readFileSync(file);
  expect(b.toString('ascii', 0, 4)).toBe('RIFF');
  expect(b.toString('ascii', 8, 12)).toBe('WAVE');
  let off = 12;
  let channels = 0; let rate = 0; let bits = 0; let fmt = 0;
  let data: Buffer | null = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const len = b.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      fmt = b.readUInt16LE(off + 8); channels = b.readUInt16LE(off + 10); rate = b.readUInt32LE(off + 12); bits = b.readUInt16LE(off + 22);
    } else if (id === 'data') data = b.subarray(off + 8, off + 8 + len);
    off += 8 + len + (len & 1);
  }
  expect(fmt).toBe(1);
  const samples = new Float32Array(data!.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = data!.readInt16LE(i * 2) / 32768;
  return { channels, rate, bits, samples };
}

function rms(x: Float32Array): number {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length));
}

describe('sound clips: community path (tier-boundary 5)', () => {
  it('the stub exports no library', () => {
    expect(stubClips).toBeNull();
  });

  it('@rv-private falls back to src/private-stubs in vite and vitest configs', () => {
    const vite = readFileSync(resolve(ROOT, 'vite.config.ts'), 'utf8');
    expect(vite).toMatch(/'@rv-private':\s*HAS_PRIVATE\s*\?\s*PRIVATE_DIR\s*:\s*resolve\(__dirname, 'src\/private-stubs'\)/);
    const node = readFileSync(resolve(ROOT, 'vitest.node.config.ts'), 'utf8');
    expect(node).toMatch(/'@rv-private':\s*HAS_PRIVATE\s*\?\s*PRIVATE_DIR\s*:\s*resolve\(__dirname, 'src\/private-stubs'\)/);
    expect(existsSync(resolve(ROOT, 'src/private-stubs/sound-clips/index.ts'))).toBe(true);
  });
});

describe('sound clips: public dist check (tier-boundary 4, 5)', () => {
  it('the leak finder knows the same ids as the engine', () => {
    expect([...LEAK_IDS]).toEqual([...SOUND_CLIP_IDS]);
  });

  it('finds hashed clip WAVs anywhere in a dist and ignores everything else', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rv-clip-leak-'));
    try {
      mkdirSync(join(dir, 'assets', 'deep'), { recursive: true });
      writeFileSync(join(dir, 'assets', 'drive-small-AbC123x_.wav'), 'x');
      writeFileSync(join(dir, 'assets', 'deep', 'valve-exhaust.wav'), 'x');
      writeFileSync(join(dir, 'assets', 'drive-small-AbC123x_.js'), 'x');
      writeFileSync(join(dir, 'assets', 'beep.wav'), 'x');
      expect(findSoundClipLeaks(dir)).toEqual(['assets/deep/valve-exhaust.wav', 'assets/drive-small-AbC123x_.wav']);
      expect(findSoundClipLeaks(join(dir, 'missing'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('precheck-community runs the leak check after the production build', () => {
    const src = readFileSync(resolve(ROOT, 'scripts/precheck-community.mjs'), 'utf8');
    expect(src).toContain("from './_sound-clip-leak.mjs'");
    expect(src).toMatch(/findSoundClipLeaks\(join\(staged, 'dist'\)\)/);
  });
});

describe.skipIf(!HAS_PRIVATE)('sound clips: the private library (R1-10)', () => {
  const dir = resolve(PRIVATE_SRC, 'sound-clips');

  it('every clip id has a WAV and a ?url import in index.ts', () => {
    const index = readFileSync(resolve(dir, 'index.ts'), 'utf8');
    for (const id of SOUND_CLIP_IDS) {
      expect(existsSync(resolve(dir, 'clips', `${id}.wav`)), id).toBe(true);
      expect(index, id).toContain(`'./clips/${id}.wav?url'`);
      expect(index, id).toContain(`'${id}':`);
    }
  });

  it('every clip is mono 24 kHz 16 bit PCM', () => {
    for (const id of SOUND_CLIP_IDS) {
      const w = readWav(resolve(dir, 'clips', `${id}.wav`));
      expect([w.channels, w.rate, w.bits], id).toEqual([1, 24000, 16]);
      expect(w.samples.length, id).toBeGreaterThan(24000 * 0.5);
    }
  });

  it('every loop is seamless: first / last 10 ms RMS within 3 dB, boundary step < 0.05 FS', () => {
    for (const id of LOOPS) {
      const { samples: x, rate } = readWav(resolve(dir, 'clips', `${id}.wav`));
      const n = Math.round(0.01 * rate);
      const head = rms(x.subarray(0, n));
      const tail = rms(x.subarray(x.length - n));
      expect(Math.abs(20 * Math.log10(head / tail)), id).toBeLessThan(3);
      expect(Math.abs(x[0] - x[x.length - 1]), id).toBeLessThan(0.05);
    }
  });

  it('the tier manifest resolves the library to commercial (tier-boundary 1)', () => {
    const manifest = loadTierManifest(resolve(PRIVATE_SRC, '..'));
    expect(resolveTier(manifest, 'src/sound-clips/index.ts').tier).toBe('commercial');
    expect(resolveTier(manifest, 'src/sound-clips/clips/drive-medium.wav').tier).toBe('commercial');
  });
});
