// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * _sound-clip-leak.mjs — finds recorded drive sound clips in a build output (plan-2280 R1-8).
 *
 * The clip library (`@rv-private/sound-clips`) is commercial; a community / public build
 * resolves it to the stub and must not carry a single clip WAV (tier-boundary 4, 5).
 * Vite emits `?url` assets as `<name>-<hash>.wav`, so a clip is recognised by its id.
 * Used by `precheck-community.mjs` after the build; the id list is checked against
 * `src/core/audio/rv-sound-clips.ts` by `tests/rv-sound-clip-assets.node.test.ts`.
 */

import { existsSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Ids of the clip library — same list as SOUND_CLIP_IDS in rv-sound-clips.ts. */
export const SOUND_CLIP_IDS = Object.freeze([
  'drive-small', 'drive-medium', 'drive-large', 'hydraulic',
  'drive-start', 'drive-stop', 'cylinder-hard', 'cylinder-cushioned', 'valve-exhaust',
]);

const CLIP_FILE = new RegExp(`^(?:${SOUND_CLIP_IDS.join('|')})(?:[-.][A-Za-z0-9_-]+)?\\.wav$`, 'i');

/** Relative paths (forward slashes) of every clip WAV below `dir`; [] when `dir` does not exist. */
export function findSoundClipLeaks(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (CLIP_FILE.test(e.name)) out.push(relative(dir, p).replace(/\\/g, '/'));
    }
  };
  walk(dir);
  return out.sort();
}
