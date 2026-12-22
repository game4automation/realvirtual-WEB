// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import { applySchema, getRegisteredFactories, resolveComponentRefs, removeComponentInstance, type ComponentContext, type RVComponent } from './rv-component-registry';
import { writeRootComponentPatch, type RootComponentPatch } from '../hmi/scene/rv-scene-edits';

/** Editing metadata also works before the simulation services exist. */
type RootComponentContext = Omit<ComponentContext, 'signalStore' | 'transportManager'> & {
  signalStore: ComponentContext['signalStore'] | null;
  transportManager: ComponentContext['transportManager'] | null;
};

/** Update authored extras and the registered live instances in either history direction.
 * Shared runtime logic: no viewer or presentation state. Explicit root/registry also
 * works during load, before the viewer adopts the registry.
 */
export function applyRootComponentPatchLive(root: Object3D, registry: NodeRegistry, patch: RootComponentPatch, context?: RootComponentContext): void {
  const rv = root.userData.realvirtual ??= {};
  writeRootComponentPatch(rv, patch);
  const path = registry.getPathForNode(root);
  if (path == null) return;
  const components = Object.keys(patch).filter(key => key !== 'removeEmpty');
  for (const component of components) {
    let instance = registry.getComponentsAt(path)?.find(([type]) => type === component)?.[1] as RVComponent | undefined;
    const factory = getRegisteredFactories().get(component);
    if (!Object.hasOwn(rv, component)) {
      if (instance) {
        (instance as { dispose?: () => void }).dispose?.();
        registry.unregisterComponent(component, path);
        removeComponentInstance(root, instance);
      }
      continue;
    }
    let created = false;
    if (!instance && factory && context) {
      created = true;
      instance = factory.create(root, null);
      factory.beforeSchema?.(instance, rv[component], component);
      registry.register(component, path, instance);
    }
    if (!instance || !factory) continue;
    applySchema(instance as unknown as Record<string, unknown>, factory.schema, rv[component]);
    if (created) factory.afterCreate?.(instance, root);
    resolveComponentRefs(instance as unknown as Record<string, unknown>, registry, root);
    if (created && context?.signalStore && context.transportManager) {
      const liveContext: ComponentContext = { ...context, signalStore: context.signalStore, transportManager: context.transportManager };
      instance.init(liveContext);
      instance.onSceneReady?.(liveContext);
    }
    (instance as { reapplyConfig?: () => void }).reapplyConfig?.();
  }
}
