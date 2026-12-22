// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-sidecar-origin — which `.kin.json` sidecar a decoded tree (and the baked asset made
 * from it) was built with (plan-2492 Phase 1 step 2b-1).
 *
 * The digest of `byteOriginOf` covers the GLB bytes only; an unsigned part's adjacent
 * `<name>.kin.json` is applied on top (`ModelCache._decode`) and is not part of it. "integrate
 * reference" compares the freshly read part with the visible placement before it changes
 * anything, so the sidecar that was applied is recorded next to the byte origin: as the TEXT
 * that was applied (compared with `===`), keyed by the tree / asset object, dying with it.
 * Absent = no sidecar was applied.
 */
const sidecars = new WeakMap<object, string>();

/** Record the sidecar text `value` was built with. */
export function carrySidecar(value: object, text: string | undefined): void {
  if (text !== undefined) sidecars.set(value, text);
}

/** The sidecar text `value` was built with, or undefined (none applied / unknown). */
export function sidecarOf(value: object | null | undefined): string | undefined {
  return value ? sidecars.get(value) : undefined;
}
