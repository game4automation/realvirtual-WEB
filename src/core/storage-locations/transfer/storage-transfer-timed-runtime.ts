// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Vector3, Object3D } from 'three';
import type { RVDrive } from '../../engine/rv-drive';
import type { MaterialFlowSelf, MU } from '../../material-flow/material-flow-self';
import type { RVStorageLocations } from '../rv-storage-locations';
import type { StorageMu } from '../rv-storage-model';

export interface TransferState {
  infeed: StorageMu | null;
  carry: StorageMu | null;
  outfeed: StorageMu | null;
}
export interface TimedTransferContext {
  storage: RVStorageLocations;
  group: number;
  state(): TransferState;
  held(ref: StorageMu | null): (MU & { restoredPosition?: [number, number, number] }) | undefined;
  setDown(mu: MU, world: Vector3): void;
  publish(): void;
  queue(): void;
}
export interface TimedTransferController {
  snapshotDrives(): readonly RVDrive[];
  start(): void;
  canAccept(): boolean;
  accept(mu: MU): boolean;
  process(data: unknown): void;
  downstream(): void;
  snapshot(): TimedTransferSnapshot;
  restore(saved: TimedTransferSnapshot): void;
  dispose(): void;
}
/** Data only; queue event ids belong to the live scheduler epoch and are never saved. */
export interface TimedTransferMotionSnapshot {
  sections: Array<{ end: number; to: number[] }>;
  index: number;
  next: number;
  active: boolean;
}
export interface TimedTransferSnapshot {
  started: boolean;
  motion: TimedTransferMotionSnapshot;
}
export type SpawnInitial = (source: Object3D) => void;
type Factory = (self: MaterialFlowSelf<any>, context: TimedTransferContext) => TimedTransferController;
let factory: Factory | undefined;

/** The DES body installs the implementation; the storage feature never imports it. */
export function installTimedTransferFactory(value: Factory): void { factory = value; }
export function createTimedTransfer(self: MaterialFlowSelf<any>, context: TimedTransferContext): TimedTransferController {
  if (!factory) throw new Error('StorageTransferTimedDESFeatureRequired');
  return factory(self, context);
}
