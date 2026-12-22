// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Sensor Data Recorder — samples sensor occupied states into ring buffers.
 *
 * Samples at a fixed rate (default 10 Hz) to build timeline data for the
 * sensor chart overlay. Each sensor gets a boolean-as-number (0/1) ring buffer.
 * A shared time buffer stores elapsed simulation seconds.
 */

import { RingBuffer } from './rv-ring-buffer';
import type { RVSensor } from './rv-sensor';
import type { NodeRegistry } from './rv-node-registry';
import { findSameNodeSensor } from './rv-mu-switcher';

export interface SensorTimeSeries {
  sensor: RVSensor | null;
  /** Stable recording target, retained while a placement is off. */
  address?: string;
  /** Sensor path (hierarchy path or node name). */
  path: string;
  /** 0 = not occupied, 1 = occupied; NaN = target absent. Step chart data. */
  state: RingBuffer<number>;
}

export class SensorDataRecorder {
  readonly timeBuffer: RingBuffer<number>;
  readonly series: SensorTimeSeries[] = [];
  private elapsedTime = 0;
  private sampleInterval: number;
  private timeSinceLastSample = 0;

  /**
   * @param capacity   Number of samples to keep per sensor.
   * @param sampleRate Samples per second (default 10 = every 100ms).
   */
  constructor(capacity = 3000, sampleRate = 10) {
    this.timeBuffer = new RingBuffer<number>(capacity);
    this.sampleInterval = 1 / sampleRate;
  }

  /** Bind sensors — call after model load. Clears existing data. */
  setSensors(sensors: RVSensor[], registry?: NodeRegistry | null): void {
    this.series.length = 0;
    this.timeBuffer.clear();
    this.elapsedTime = 0;
    this.timeSinceLastSample = 0;

    this.refreshSensors(sensors, registry);
  }

  /** Refresh inventory without dropping recording addresses or samples. */
  refreshSensors(sensors: readonly RVSensor[], registry?: NodeRegistry | null): void {
    // Transport inventories can still contain handles superseded by a second
    // init of the same node. Only the registered component owns that address.
    if (registry) sensors = sensors.filter(sensor => {
      const path = registry.getPathForNode(sensor.node);
      return path !== null && findSameNodeSensor(sensor.node, registry) === sensor;
    });
    const remaining = new Set(sensors);
    const pathOf = (s: RVSensor): string => registry?.getPathForNode(s.node)
      ?? (s.node.userData?.rv as { path?: string } | undefined)?.path ?? s.node.name;
    for (const series of this.series) {
      series.sensor = sensors.find(s => series.address
        ? registry?.getAddressForNode(s.node) === series.address : pathOf(s) === series.path) ?? null;
      if (series.sensor) remaining.delete(series.sensor);
    }
    for (const sensor of remaining) {
      const state = new RingBuffer<number>(this.timeBuffer.capacity);
      for (let i = 0; i < this.timeBuffer.count; i++) state.push(Number.NaN);
      this.series.push({ sensor, path: pathOf(sensor), state,
        address: registry?.getAddressForNode(sensor.node) ?? undefined });
    }
  }

  /** Call every simulation fixed-update tick. */
  sample(dt: number): void {
    this.elapsedTime += dt;
    this.timeSinceLastSample += dt;

    if (this.timeSinceLastSample < this.sampleInterval) return;
    this.timeSinceLastSample -= this.sampleInterval;

    this.timeBuffer.push(this.elapsedTime);
    for (const s of this.series) {
      s.state.push(s.sensor ? (s.sensor.occupied ? 1 : 0) : Number.NaN);
    }
  }

  /** Clear all recorded data. */
  clear(): void {
    this.timeBuffer.clear();
    this.elapsedTime = 0;
    this.timeSinceLastSample = 0;
    for (const s of this.series) {
      s.state.clear();
    }
  }
}
