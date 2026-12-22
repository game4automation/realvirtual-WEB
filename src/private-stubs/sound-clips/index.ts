// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * sound-clips/index.ts — community stub of the drive sound clip library (plan-2280).
 *
 * The recorded clips live in the private tree (`@rv-private/sound-clips`, commercial tier).
 * Without it the alias resolves here: no library, every Sound keeps the synthesis
 * (`src/core/audio/rv-sound-clips.ts` treats `null` as "no clips").
 */

export const soundClips: { readonly clips: Readonly<Record<string, string>> } | null = null;
