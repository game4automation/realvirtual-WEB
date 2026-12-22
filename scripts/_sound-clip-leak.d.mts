// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Type declarations for `_sound-clip-leak.mjs` so the Node test suite type-checks
 * without enabling `allowJs`. Keep in sync with the runtime exports.
 */

export const SOUND_CLIP_IDS: readonly string[];

export function findSoundClipLeaks(dir: string): string[];
