// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Side-effect-free seam between the DES runner and the `Agv` behaviour (LOP #473).
 *
 * The DES runner must not import `behaviors/Agv.ts`: like every behaviour module it registers its
 * definition (`defineLibraryComponent`, name patterns `*Agv*` / `*AGV*`) as a load side effect.
 * The runner only needs to recover the Agv type of a DES instance for the fleet snapshot, so the
 * check lives here and imports nothing but types (erased at build time).
 */
import type { AgvSelf } from '../Agv';

/** Recover the Agv type after the material-flow registry's generic boundary. */
export function agvSelfForSnapshot(self: unknown): AgvSelf {
  if (!self || typeof self !== 'object' || !('local' in self) || !self.local
    || typeof self.local !== 'object' || !('kernelKind' in self.local)
    || self.local.kernelKind !== 'des') throw new Error('Agv snapshot requires a DES Agv instance');
  return self as AgvSelf;
}
