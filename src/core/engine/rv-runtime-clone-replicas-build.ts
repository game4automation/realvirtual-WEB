// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-runtime-clone-replicas-build.ts — components that travel to RUNTIME
 * CLONES (plan-2325 Phase 2): the replica BUILDER, loaded lazily by the core
 * module `rv-runtime-clone-replicas.ts` (nothing imports this file statically).
 *
 * A runtime clone (a `Chain` element, a `Source` MU on the clone path) loses
 * its rv extras in the one strip (`stripRuntimeCloneExtras`) so no later pass
 * builds live components on it. A component type that must nevertheless act on
 * every clone — a `TransportStopper` with `Push` riding a chain dog — DECLARES
 * it with the capability `runtimeClone: 'replicate'` (contract-bake-picking
 * rule 6: the component declares, nobody lists types centrally). Then:
 *
 *  1. **Note.** The strip writes a plain-data note of the declared components
 *     (`RV_CLONE_REPLICAS_KEY`: type key + field values) before it deletes the
 *     extras. Plain data, so it survives `Object3D.clone()` like the other facts
 *     the strip keeps.
 *  2. **Replica.** The cloning owner calls {@link replicateCloneComponents} AFTER
 *     parenting the clone: create → applySchema → setComponentInstance →
 *     init(ctx), with the LIVE field values of the template's component on top.
 *     A replica is NOT registered in the NodeRegistry and carries no identity
 *     (contract-node-identity rules 6 and 7: a runtime clone is no node of any
 *     file, the id index equals the scene). It is never written to a document
 *     (contract-bake-picking rule 13): its node carries no extras, and the clone
 *     itself is pruned / never saved.
 *  3. **Template inert.** The real component on the TEMPLATE would act at the
 *     template's pose; the owner switches it inert ({@link registerRuntimeTemplate}
 *     → `setRuntimeTemplate(true)`).
 *  4. **Live.** A field edit on the template component reaches every replica
 *     ({@link syncRuntimeReplicas}, called from the component's `reapplyConfig`).
 *     Adding, removing or restoring the declared component on the template
 *     ({@link notifyReplicatingComponentChanged}, called from its init / dispose)
 *     makes the owner rebuild the replicas of its live clones.
 *  5. **Lifecycle.** {@link replicateCloneComponents} returns a handle; the owner
 *     disposes it with the clone (chain dispose, MU removal / reset).
 *
 * Ghosts and previews of a Source never get replicas: only the owner's real
 * clone path calls {@link replicateCloneComponents}.
 *
 * **Lazy builder.** This file is loaded on demand: requested when an
 * owner registers a template that replicates (or one gains such a component).
 * Until it has arrived, {@link replicateCloneComponents} builds nothing; once
 * it arrives, every owner that registered meanwhile rebuilds the replicas of
 * its live clones — the same rebuild path as an editor add.
 * {@link whenRuntimeReplicasReady} resolves then (tests, diagnostics).
 */

import type { Object3D } from 'three';
import type { ComponentContext, ComponentFactory, ComponentSchema, RVComponent } from './rv-component-registry';
import {
  applySchema,
  getComponentInstances,
  getRegisteredFactories,
  removeComponentInstance,
  setComponentInstance,
} from './rv-component-registry';
import type { RVMovingUnit } from './rv-mu';
import { isMUNode } from './rv-mu-collider-bounds';
import { cloneTemplateOf } from './rv-runtime-clone';
import {
  baseTypeOf,
  replicaLinks,
  replicaNotesOf,
  replicaSet,
  replicatesOnRuntimeClone,
  RV_CLONE_REPLICAS_KEY,
  type CloneReplicaNote,
  type ReplicaHandle,
  type RuntimeReplicaAware,
} from './rv-runtime-clone-replicas';

/** Factory of a replicating extras key, or null. */
function factoryOf(key: string): ComponentFactory | null {
  if (!replicatesOnRuntimeClone(key)) return null;
  const factories = getRegisteredFactories();
  return factories.get(key) ?? factories.get(baseTypeOf(key)) ?? null;
}

/** Template instances on `node` built by `factory` (matched by the class's schema object), in order. */
function instancesOfFactory(node: Object3D, factory: ComponentFactory): (RVComponent & RuntimeReplicaAware)[] {
  const replicas = replicaSet();
  const out: (RVComponent & RuntimeReplicaAware)[] = [];
  for (const inst of getComponentInstances(node)) {
    if (replicas.has(inst)) continue;
    const schema = (inst.constructor as { schema?: unknown }).schema;
    if (schema === factory.schema) out.push(inst as RVComponent & RuntimeReplicaAware);
  }
  return out;
}

/** The node of `toRoot` at the same name path below it as `node` is below `fromRoot` (roots may differ in name). */
function counterpartByNames(fromRoot: Object3D, toRoot: Object3D, node: Object3D): Object3D | null {
  if (node === fromRoot) return toRoot;
  const names: string[] = [];
  for (let n: Object3D | null = node; n && n !== fromRoot; n = n.parent) {
    if (!n.parent) return null;
    names.push(n.name);
  }
  let c: Object3D | undefined = toRoot;
  for (let i = names.length - 1; i >= 0 && c; i--) {
    const name = names[i];
    c = c.children.find((child) => child.name === name);
  }
  return c ?? null;
}

/** Copy every schema field of `from` onto `to` (live template values onto a replica). */
function copySchemaFields(from: object, to: object, schema: ComponentSchema): void {
  const src = from as Record<string, unknown>;
  const dst = to as Record<string, unknown>;
  for (const key of Object.keys(schema)) {
    if (!(key in src)) continue;
    const value = src[key];
    const vec = value as { isVector3?: boolean; clone?: () => unknown } | null;
    if (vec && vec.isVector3 && typeof vec.clone === 'function') {
      const target = dst[key] as { isVector3?: boolean; copy?: (v: unknown) => unknown } | undefined;
      if (target && target.isVector3 && typeof target.copy === 'function') target.copy(value);
      else dst[key] = vec.clone();
    } else if (schema[key].type === 'json' && value !== null && typeof value === 'object') {
      try { dst[key] = structuredClone(value); } catch { dst[key] = value; }
    } else {
      dst[key] = value;
    }
  }
}

/** Source replicas belong to one MU; Chain elements keep traversing the whole clone. */
function visitReplicaNodes(clone: Object3D, stopAtChildMUs: boolean, visit: (node: Object3D) => void): void {
  const walk = (node: Object3D): void => {
    if (stopAtChildMUs && node !== clone && isMUNode(node)) return;
    visit(node);
    for (const child of node.children) walk(child);
  };
  walk(clone);
}

/** Rewrite notes from CURRENT template components, using exact pairs on Source MUs. */
export function refreshReplicaNotes(template: Object3D, clone: Object3D): void {
  if (cloneTemplateOf(clone)) {
    visitReplicaNodes(clone, true, (node) => {
      const notes = replicaNotesOf(cloneTemplateOf(node)?.userData.realvirtual);
      if (notes) node.userData[RV_CLONE_REPLICAS_KEY] = notes;
      else delete node.userData[RV_CLONE_REPLICAS_KEY];
    });
    return;
  }
  // Chain elements are unpaired: preserve their existing name-path rebuild.
  clone.traverse((node) => { delete node.userData[RV_CLONE_REPLICAS_KEY]; });
  template.traverse((tNode) => {
    const notes = replicaNotesOf(tNode.userData?.realvirtual as Record<string, unknown> | undefined);
    if (!notes) return;
    const cNode = counterpartByNames(template, clone, tNode);
    if (cNode) cNode.userData[RV_CLONE_REPLICAS_KEY] = notes;
  });
}

/** The core wrapper `replicateCloneComponents` documents the contract (step 2 above). */
export function replicateCloneComponents(
  clone: Object3D,
  template: Object3D,
  ctx: ComponentContext,
  carrier: RVMovingUnit | null,
): ReplicaHandle | null {
  const replicas = replicaSet();
  const links = replicaLinks();
  const built: { node: Object3D; inst: RVComponent; template: object }[] = [];
  visitReplicaNodes(clone, carrier !== null, (node) => {
    const notes = node.userData?.[RV_CLONE_REPLICAS_KEY] as CloneReplicaNote[] | undefined;
    if (!Array.isArray(notes) || notes.length === 0) return;
    const tNode = cloneTemplateOf(node) ?? counterpartByNames(clone, template, node);
    if (!tNode) return;
    const used = new Map<object, number>();
    for (const note of notes) {
      const factory = factoryOf(note.type);
      if (!factory) continue;
      const k = used.get(factory) ?? 0;
      used.set(factory, k + 1);
      const tInst = instancesOfFactory(tNode, factory)[k];
      if (!tInst) continue;
      const inst = factory.create(node, null) as RVComponent & RuntimeReplicaAware;
      const fields = { ...note.fields };
      factory.beforeSchema?.(inst, fields, note.type);
      applySchema(inst as unknown as Record<string, unknown>, factory.schema, fields);
      copySchemaFields(tInst, inst, factory.schema);
      replicas.add(inst);
      let link = links.get(tInst);
      if (!link) links.set(tInst, link = { schema: factory.schema, replicas: new Set() });
      link.replicas.add(inst);
      inst.onRuntimeReplica?.({ carrier, template: tInst });
      setComponentInstance(node, inst);
      try {
        inst.init(ctx);
      } catch (e) {
        console.warn(`[runtime-clone] replica ${note.type} on "${node.name}" failed to init:`, e);
      }
      built.push({ node, inst, template: tInst });
    }
  });
  if (built.length === 0) return null;
  let disposed = false;
  return {
    instances: built.map((b) => b.inst),
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const b of built) {
        try { b.inst.dispose?.(); } catch (e) {
          console.warn('[runtime-clone] replica dispose failed:', e);
        }
        removeComponentInstance(b.node, b.inst);
        links.get(b.template)?.replicas.delete(b.inst);
        replicas.delete(b.inst);
      }
    },
  };
}

/** See the core wrapper `syncRuntimeReplicas`. */
export function syncRuntimeReplicas(templateInstance: object): void {
  const link = replicaLinks().get(templateInstance);
  if (!link || link.replicas.size === 0) return;
  for (const replica of link.replicas) {
    copySchemaFields(templateInstance, replica, link.schema);
    (replica as { reapplyConfig?: () => void }).reapplyConfig?.();
  }
}
