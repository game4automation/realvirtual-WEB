// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { MUDataStore } from './rv-mu-data';
import type { MUDataValue } from './rv-mu-data-types';
import { isRemoteOwnershipActive } from './rv-slot-authority';

/** Open seam: importing script/command access never loads the feature body. */
export interface MUDataAccessHandle {
  readonly active: boolean;
  readonly documentsActive?: boolean;
  readonly store: Pick<MUDataStore, 'get' | 'set' | 'setField' | 'fields' | 'script'>;
}

export function getMUDataAccess(viewer: { getPlugin(id: string): unknown }): MUDataAccessHandle | null {
  return (viewer.getPlugin('mu-data-runtime') as { handle?: MUDataAccessHandle } | undefined)?.handle ?? null;
}

/**
 * LOP #465: the id the MU data store keys a DISPLAY MU by. A DES visual is a runtime
 * clone with its own engine id; the run stamps the logical DES MU id on it as
 * `muDataId` (des-mu-visuals.ts). Every other MU is keyed by its own id.
 */
export function muDataIdOf(mu: { readonly id: number }): number {
  const stamped = (mu as { muDataId?: number }).muDataId;
  return stamped ?? mu.id;
}

export function muDataStationsActive(handle: Pick<MUDataAccessHandle, 'active' | 'documentsActive'>): boolean {
  return (handle.documentsActive ?? handle.active) && !isRemoteOwnershipActive();
}

/** A declared unset field reads undefined; an undeclared field still throws. */
export function readMUData(handle: MUDataAccessHandle | null, id: number, field: string, generation?: number): MUDataValue | undefined {
  if (!handle) throw new Error('MU data feature is unavailable');
  return handle.store.script(handle, 'mu.data.legacy.get', [id, field, undefined, generation], '') as MUDataValue | undefined;
}

export function writeMUData(handle: MUDataAccessHandle | null, id: number, field: string, value: unknown, writer: string, generation?: number): void {
  if (!handle || !muDataStationsActive(handle)) {
    throw new Error('MU data writes require active continuous simulation with local ownership');
  }
  // The store owns validation and Problems, including deduplication and retirement.
  handle.store.script(handle, 'mu.data.legacy.set', [id, field, value, generation], writer);
}
