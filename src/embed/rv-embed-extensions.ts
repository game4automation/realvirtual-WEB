// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Open extension seam for hosts without the full viewer's plugin system.
 * Factories may register before construction or during a component activation;
 * each viewer reconciles them before loading and after the loader returns.
 */

import { lazyCoreComponentFeatures } from '../core/engine/rv-lazy-core-components';
import type { Object3D, Scene } from 'three';
import type { LoadResult } from '../core/engine/rv-scene-loader';
import type { NodeRegistry } from '../core/engine/rv-node-registry';
import type { SignalStore } from '../core/engine/rv-signal-store';
import type { RVLogicEngine } from '../core/engine/rv-logic-engine';

/** What an extension sees of a loaded model. */
export interface RVEmbedExtensionContext {
  readonly scene: Scene;
  readonly root: Object3D;
  readonly registry: NodeRegistry;
  readonly signalStore: SignalStore;
  /** The model's LogicStep engine, or null when the model has none. */
  readonly logicEngine: RVLogicEngine | null;
  readonly loadResult: LoadResult;
  /** True once a newer load or a dispose superseded this context. */
  readonly isStale: () => boolean;
  /** Aborted on dispose or a superseding load; async hooks must stop their work. */
  readonly signal: AbortSignal;
}

export interface RVEmbedExtension {
  onBeforeModelLoad?(): void;
  /** The scene is complete. `loadModel` awaits the returned promise unless the context is aborted. */
  onModelLoaded?(context: RVEmbedExtensionContext): void | Promise<void>;
  /** TickStage.PRE of one fixed step (seconds): after the early pass (LogicSteps), before drives. Must not allocate. */
  onFixedUpdate?(dt: number): void;
  /** TickStage.SIM: after drives / transport moved in this step. */
  onFixedUpdateSim?(dt: number): void;
  /** TickStage.POST: end of the step. */
  onFixedUpdatePost?(dt: number): void;
  /** The current model is about to be torn down. */
  onModelCleared?(): void;
  /** The viewer is disposed; the instance is never called again. */
  dispose?(): void;
}

export type RVEmbedExtensionFactory = () => RVEmbedExtension;

const factories = new Set<RVEmbedExtensionFactory>();
export function registerEmbedExtension(factory: RVEmbedExtensionFactory): () => void {
  factories.add(factory);
  return () => { factories.delete(factory); };
}
/** Live registry; viewers reconcile outside the fixed-step hot path. */
export function embedExtensionFactories(): Iterable<RVEmbedExtensionFactory> { return factories; }

const features = new Map<string, { load: () => Promise<unknown>; pending?: Promise<unknown>; loaded?: boolean }>();
export function registerEmbedComponentFeature(type: string, load: () => Promise<unknown>): void {
  features.set(type, { load });
}
export const embedComponentFeatures = {
  pendingComponentTriggerTypes(): ReadonlySet<string> {
    return new Set([...lazyCoreComponentFeatures.pendingComponentTriggerTypes(),
      ...[...features].filter(([, f]) => !f.loaded).map(([type]) => type)]);
  },
  async ensureForComponentTypes(types: Iterable<string>): Promise<void> {
    const requested = [...types];
    await lazyCoreComponentFeatures.ensureForComponentTypes(requested);
    for (const type of requested) {
      const feature = features.get(type);
      if (!feature || feature.loaded) continue;
      feature.pending ??= Promise.resolve().then(feature.load);
      try { await feature.pending; feature.loaded = true; }
      finally { feature.pending = undefined; }
    }
  },
};
