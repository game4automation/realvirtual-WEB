// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * SensorRecorderPlugin — Samples sensor occupied states into ring buffers.
 *
 * Lazily registered by SensorChartOverlay on first open.
 * UI components access data via viewer.getPlugin<SensorRecorderPlugin>('sensor-recorder').
 */

import type { RVViewerPlugin } from '../core/rv-plugin';
import type { RVViewer } from '../core/rv-viewer';
import type { LoadResult } from '../core/engine/rv-scene-loader';
import { SensorDataRecorder } from '../core/engine/rv-sensor-recorder';

export class SensorRecorderPlugin implements RVViewerPlugin {
  readonly id = 'sensor-recorder';
  readonly recorder = new SensorDataRecorder(3000, 10);

  private viewer: RVViewer | null = null;
  private readonly unsubs: Array<() => void> = [];
  private generation = 0;

  onModelLoaded(_result: LoadResult, viewer: RVViewer): void {
    this.onModelCleared();
    this.viewer = viewer;
    const generation = this.generation;
    const removed = new WeakSet<object>();
    let ready = false;
    const refresh = () => {
      if (!ready) return;
      this.recorder.refreshSensors(
        (viewer.transportManager?.sensors ?? []).filter(sensor => !removed.has(sensor)), viewer.registry);
    };
    const offSensors = viewer.transportManager?.onSensorsChanged((_added, retired) => {
      // Disposal notifies before registry unregistration. Retire the handles,
      // not their nodes: a new component on the same reference root is valid.
      for (const sensor of retired ?? []) removed.add(sensor);
      refresh();
    });
    if (offSensors) this.unsubs.push(offSensors);
    this.unsubs.push(viewer.on('layout-content-added', refresh));
    this.unsubs.push(viewer.on('layout-content-removed', ({ root }) => {
      for (const sensor of viewer.transportManager?.sensors ?? []) {
        for (let node = sensor.node as typeof root | null; node; node = node.parent) {
          if (node === root) { removed.add(sensor); break; }
        }
      }
      refresh();
    }));
    // Sensors of placed references register AFTER this callback (scene-ready
    // contract) — take the complete list once they are all in.
    void viewer.whenSceneReady().then(() => {
      if (this.viewer === viewer && this.generation === generation) {
        ready = true;
        refresh();
      }
    });
  }

  onModelCleared(): void {
    this.generation++;
    for (const off of this.unsubs.splice(0)) off();
    this.recorder.setSensors([]);
    this.viewer = null;
  }

  dispose(): void {
    this.onModelCleared();
  }

  onFixedUpdatePost(dt: number): void {
    this.recorder.sample(dt);
  }
}
