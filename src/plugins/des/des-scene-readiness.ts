// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../../core/rv-viewer';

/** Structural capabilities keep the snap registry owned by its plugin. */
interface SceneBindingHost {
  getPlugin?(id: string): unknown;
}
interface SnapReadiness {
  isSceneReady?(): boolean;
  whenReady?(): Promise<void>;
  onSceneReady?(listener: () => void): () => void;
}
interface SceneBinding {
  readonly hasSceneBinding: boolean;
  onSceneUnbind(cleanup: () => void): void;
}
function snapsOf(host: SceneBindingHost | undefined): SnapReadiness | undefined {
  return host?.getPlugin?.('snap-point') as SnapReadiness | undefined;
}

/** A narrow bind host need not be a viewer; the debt machinery listens on the viewer's events. */
function debtViewer(host: SceneBindingHost | undefined): RVViewer | undefined {
  const viewer = host as RVViewer | undefined;
  return typeof viewer?.emit === 'function' && typeof viewer.loadGeneration === 'number' ? viewer : undefined;
}

const watching = new WeakMap<SceneBinding, () => void>();
/**
 * Each binding subscribes until its ordinary scene-unbind cleanup. A completed
 * scan invalidates only a binding which already existed, including an empty
 * early binding. A scan completed before this subscription adds no debt.
 * Load and kernel identity prevent an old binding raising debt, without retaining a scene.
 */
export function watchDesSceneScan(host: SceneBindingHost, binding: SceneBinding): void {
  const viewer = debtViewer(host), snaps = snapsOf(host);
  if (!viewer || !snaps?.onSceneReady) return;
  watching.get(binding)?.();
  const load = viewer.loadGeneration;
  const kernel = viewer.simulationKernel;
  const identity = kernel && new WeakRef(kernel);
  const off = snaps.onSceneReady(() => {
    if (viewer.loadGeneration !== load || viewer.simulationKernel !== identity?.deref()
        || !binding.hasSceneBinding) return;
    // Registry completion is a topology change, even with zero placed references.
    viewer.emit('des-scene-binding-invalidated');
  });
  watching.set(binding, off);
  binding.onSceneUnbind(() => {
    if (watching.get(binding) !== off) return;
    watching.delete(binding);
    off();
  });
}

/**
 * Join only an actually pending plugin scan; the normal idle path stays synchronous.
 * 9.3 order: model-loaded permits an early DES bind; placements increment the
 * generation; idle schedules its job, then placements-materialized pairs snaps.
 * Both debt deliveries wait in core while the main-model scan awaits whenSceneReady.
 * The scan registers/pairs the complete registry, releases readiness, and its
 * binding subscriber raises the same debt. The waiting delivery and subscriber
 * coalesce in core's scheduler; ONE rebind records the final scene generation.
 * A later idle sees that served generation and does nothing. With no references
 * the zero-count settle still pairs, and scan completion supplies the only debt.
 * All execution, hold, restore and run-preparation rules stay in the existing
 * funnel: this helper never calls rebindScene or restarts a run itself.
 */
export function pendingDesSceneScan(host: SceneBindingHost | undefined): Promise<void> | null {
  const snaps = snapsOf(host);
  return snaps?.isSceneReady?.() === false ? snaps.whenReady?.() ?? null : null;
}
