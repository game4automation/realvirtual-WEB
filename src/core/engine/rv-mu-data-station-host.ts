// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalValue } from '../../interfaces/base-industrial-interface';
import type { MUDataJson } from './rv-mu-data-doc-types';
import type { RVSensor } from './rv-sensor';
import type { RVMovingUnit } from './rv-mu';

/** One presence; continuous targets have neither generation nor arrivalSeq. */
export interface StationTarget {
  readonly id: number;
  readonly generation?: number;
  readonly arrivalSeq?: number;
  readonly gone?: boolean;
  readonly doc?: MUDataJson | null;
}

export interface StationHost {
  readonly synchronousTriggers: boolean;
  /** Cold-path binding inventory notification; continuous hosts need no work. */
  reapply?(station: object): void;
  /** Rebase an ordered trigger without manufacturing an edge on input replay. */
  replayTrigger?(station: object, level: boolean): void;
  bound(station: object): boolean;
  current(station: object): StationTarget | null;
  /** Lifecycle check at acceptance, independent of sensor detection. */
  alive(station: object, target: StationTarget): boolean;
  present(station: object, target: StationTarget): boolean;
  /** Undefined keeps the continuous dt countdown and tick-start pulse. */
  now(): number | undefined;
  scheduleDue(station: object, t: number): void;
  read(station: object, field: string, address: string | null): SignalValue | undefined;
  random(station: object): number;
}

/** Live accessors keep rebinds and reseeding visible without per-tick setup. */
export interface ContinuousStationAccess {
  sensor(): RVSensor | null;
  read(field: string, address: string | null): SignalValue | undefined;
  random(): number;
}

export class ContinuousStationHost implements StationHost {
  readonly synchronousTriggers = true;
  private readonly stations = new WeakMap<object, ContinuousStationAccess>();

  register(station: object, access: ContinuousStationAccess): void { this.stations.set(station, access); }
  unregister(station: object): void { this.stations.delete(station); }
  bound(station: object): boolean { return this.stations.get(station)?.sensor() != null; }
  current(station: object): StationTarget | null {
    return this.stations.get(station)?.sensor()?.occupiedMU ?? null;
  }
  alive(_station: object, target: StationTarget): boolean {
    const mu = target as RVMovingUnit;
    return !mu.markedForRemoval && !mu.logicalLifecycleEnded;
  }
  present(station: object, target: StationTarget): boolean {
    return this.stations.get(station)?.sensor()?.getDetectedMU(target.id) != null;
  }
  now(): undefined { return undefined; }
  scheduleDue(_station: object, _t: number): void {}
  read(station: object, field: string, address: string | null): SignalValue | undefined {
    return this.stations.get(station)?.read(field, address);
  }
  random(station: object): number { return this.stations.get(station)!.random(); }
}

export const continuousStationHost = new ContinuousStationHost();
