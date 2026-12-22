// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Decoder-owned marker, never accepted from JSON or serialized into a macro.
 * A recorded macro has no marker until it actually crosses a file/model reader. */
const loaded = new WeakSet<object>();
export function markLoadedNativeMacro(macro: object): void { loaded.add(macro); }
export function isLoadedNativeMacro(macro: object): boolean { return loaded.has(macro); }
