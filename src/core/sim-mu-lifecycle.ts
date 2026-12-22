// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';

export interface MuIdentity { readonly id: number; readonly generation: number }
export interface MuSpawn extends MuIdentity {
  readonly templateNode: Object3D | null;
  readonly templateExtras: Readonly<Record<string, unknown>> | null;
}

/** A part reached (arrival) or left (departure) one DES component; `t` is the simulation time in seconds. */
export interface MuArrival extends MuIdentity { readonly componentKey: string | null; readonly t: number }

export type SpawnListener = (owner: string, cb: (event: MuSpawn) => void) => () => void;
export type RetireListener = (owner: string, cb: (event: MuIdentity) => void) => () => void;
export type ArrivalListener = (owner: string, cb: (event: MuArrival) => void) => () => void;
