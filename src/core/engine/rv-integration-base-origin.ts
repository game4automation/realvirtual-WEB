// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Session-only proof, attached only at the marker bake or a hash-checked base read. */
import { byteOriginOf, carryByteOrigin } from './rv-script-trust';

const integrationBases = new WeakSet<ArrayBuffer>();
export function recordIntegrationBase(bytes: ArrayBuffer): ArrayBuffer {
  integrationBases.add(bytes);
  return bytes;
}
export function isIntegrationBase(bytes: ArrayBuffer): boolean { return integrationBases.has(bytes); }

/** The signature worker may transfer its input. Never hand it the retained base. */
export function copyIntegrationInput(bytes: ArrayBuffer): ArrayBuffer {
  const copy = bytes.slice(0);
  carryByteOrigin(copy, byteOriginOf(bytes));
  if (isIntegrationBase(bytes)) recordIntegrationBase(copy);
  return copy;
}
