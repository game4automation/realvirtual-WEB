// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import { intakeNativeBytes } from './rv-native-byte-intake';

/** Real byte decodes retain every parser carrier, even without an opening.
 * The URL-only seam has no byte inventory until it has a receiving opening.
 * A warm cache must re-admit into that receiver, never the source opening. */
export async function intakeCachedNativeBytes(root: Object3D, openId: number | undefined, current: () => boolean): Promise<void> {
  if (!current()) throw new Error('The receiving document changed');
  await intakeNativeBytes(openId, { root }, false, current);
  if (!current()) throw new Error('The receiving document changed');
}
