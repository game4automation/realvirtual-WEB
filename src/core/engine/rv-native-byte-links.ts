// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Installed only after a native decode. Copying metadata never adds a join. */
export const nativeByteLinks: { has?(value: object): boolean; carry?(from: object, to: object): void } = {};
export function carryNativeByteKeys(from: object, to: object): void { nativeByteLinks.carry?.(from, to); }
