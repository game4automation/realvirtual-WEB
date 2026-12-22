// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Plant writers keep running with an external PLC. Component feedback slots only
 * write PLC inputs, so cannot produce a plant-internal PLC output. ST programs
 * are not logic roots. The built-in SetSignalBool and SetSignalFloat steps are
 * the signal writers; the step-builder registry declares no additional writers.
 * Detection is collected on demand, never per frame.
 */
import { parseActiveOnly, isActiveForState } from './rv-active-only';
import type { NodeRegistry } from './rv-node-registry';
import type { AutoMapViewerLike } from '../import/rv-model-plc-signals';

export interface PlantLogicRoot {
  name: string;
  active?: unknown;
  writes: { signalName: string; step: string }[];
}
export function plantInternalReason(name: string, writer: string): string {
  return `${name} is written by plant logic ${writer} that keeps running with an external PLC \u2014 it is never mapped to a controller`;
}
export function detectPlantInternalSignals(input: {
  roots: PlantLogicRoot[];
  signalTypes: ReadonlyMap<string, string>;
}): ReadonlyMap<string, { writer: string }> {
  const result = new Map<string, { writer: string }>();
  for (const root of input.roots) {
    if (!isActiveForState(parseActiveOnly({ Active: root.active }), true)) continue;
    for (const write of root.writes) {
      if (input.signalTypes.get(write.signalName)?.startsWith('PLCOutput') && !result.has(write.signalName)) {
        result.set(write.signalName, { writer: `${root.name}/${write.step}` });
      }
    }
  }
  return result;
}
export function collectPlantInternalSignals(viewer: AutoMapViewerLike | null | undefined): ReadonlyMap<string, { writer: string }> {
  const registry = viewer?.registry;
  const roots: PlantLogicRoot[] = [];
  const signalTypes = new Map<string, string>();
  const namesByPath = new Map<string, string>();
  for (const type of ['PLCOutputBool', 'PLCInputBool', 'PLCOutputFloat', 'PLCInputFloat', 'PLCOutputInt', 'PLCInputInt']) {
    for (const { path, instance } of registry?.getAll<{ signalName?: string }>(type) ?? []) {
      const node = registry!.getNode(path);
      const rv = node?.userData.realvirtual as Record<string, Record<string, unknown>> | undefined;
      const name = instance?.signalName || String(rv?.[type]?.Name || node?.name || '');
      if (name) { signalTypes.set(name, type); namesByPath.set(path, name); }
    }
  }
  // Older structural collectors only expose PLC entries; a full registry exposes nodes.
  const full = registry as (typeof registry & Partial<Pick<NodeRegistry, 'forEachNode' | 'resolve' | 'resolveSignalReference'>>);
  full?.forEachNode?.((_path, node) => {
    const rv = node.userData.realvirtual as Record<string, Record<string, unknown>> | undefined;
    const type = Object.keys(rv ?? {}).find(k => k.startsWith('LogicStep_'));
    if (!type || !type.endsWith('Container')) return;
    const parentRv = node.parent?.userData.realvirtual ?? {};
    if (Object.keys(parentRv).some(k => k.startsWith('LogicStep_'))) return;
    for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
      if (ancestor.userData.realvirtual?.LogicStep_MaintenanceProcedure) return;
    }
    const root: PlantLogicRoot = { name: node.name, active: rv?.[type]?.Active, writes: [] };
    const visit = (step: typeof node): void => {
      const data = step.userData.realvirtual as Record<string, Record<string, unknown>> | undefined;
      if (data?.LogicStep_MaintenanceProcedure) return;
      for (const key of ['LogicStep_SetSignalBool', 'LogicStep_SetSignalFloat']) {
        const ref = data?.[key]?.Signal as Parameters<NodeRegistry['resolve']>[0];
        if (!ref) continue;
        const hit = ref.path ? full?.resolveSignalReference?.(ref.path, step) : undefined;
        const path = hit?.resolved ? hit.path : full?.resolve?.(ref, undefined, step).signalAddress;
        const name = path ? namesByPath.get(path) : undefined;
        if (name) root.writes.push({ signalName: name, step: step.name });
      }
      for (const child of step.children) visit(child);
    };
    visit(node);
    roots.push(root);
  });
  return detectPlantInternalSignals({ roots, signalTypes });
}
