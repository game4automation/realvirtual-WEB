// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { getSceneStore } from '../hmi/scene/scene-store-singleton';
import { placementRootOf, toStoredMapping } from './rv-signal-mapping-address';
import { ROOT_OCCURRENCE } from './rv-node-id';
import type { SignalMapping } from '../../plugins/layout-planner/rv-layout-store';
import type { SignalStore } from './rv-signal-store';
import { getSignalRenamePlcAdapter, type SignalRenamePlan, type SignalRenamePlcAdapter, type SignalRenameStep, type SignalRenameViewerLike } from './rv-signal-rename';
import { signalRenameDocTargetForScene, type SignalRenameDocTarget, type SignalRenameEnvironment } from './rv-signal-rename-coordinator';

/** Route a user-requested rename before its document transactions begin. */
export function routeSignalRenameSteps(
  viewer: SignalRenameViewerLike, env: SignalRenameEnvironment, plan: SignalRenamePlan, store: SignalStore,
): {
  docSteps: Map<SignalRenameDocTarget, SignalRenameStep[]>;
  storeOnly: SignalRenameStep[];
  plc: SignalRenamePlcAdapter | null;
  plcSteps: SignalRenameStep[];
  connectStep: boolean;
  historianStep: SignalRenameStep | undefined;
} | { reason: string } {
  const { oldName, newName } = plan;
  const docSteps = new Map<SignalRenameDocTarget, SignalRenameStep[]>();
  const storeOnly: SignalRenameStep[] = [];
  const registry = viewer.registry;
  const signalNode = registry?.getNode(plan.nodePath);
  const modelOccurrence = signalNode ? registry!.docOccurrenceOf(signalNode) : null;
  for (const step of plan.steps) {
    if (!step.write) continue;
    let edit = step;
    let target: SignalRenameDocTarget | null | undefined;
    if (step.kind === 'placed-mapping') {
      const root = registry && step.placedId ? placementRootOf(registry, step.placedId) : null;
      const nodePath = root ? registry!.getPathForNode(root) : null;
      const occurrence = root ? registry!.docOccurrenceOf(root) : null;
      // The signal's defining document is `model`. A placement reference belongs
      // to its parent document, not its content occurrence or the active editor.
      if (occurrence !== null && occurrence === modelOccurrence) target = env.docs.model;
      else if (occurrence === ROOT_OCCURRENCE) {
        const scene = getSceneStore();
        target = env.docs.overlay ?? (scene ? signalRenameDocTargetForScene(viewer, scene as never) : null);
      } else if (occurrence === null) {
        // Legacy, path-only registries have no occurrence index.
        target = env.docs.overlay ?? env.docs.model;
      }
      if (!root || !nodePath || !target) { storeOnly.push(step); continue; }
      const stored = (value: unknown, renamed = false) => structuredClone((value as SignalMapping[]).map((m, i) => {
        // Conversion happens before the rename starts: legacy internal sources
        // still register under oldName. Only use it for THIS changed mapping;
        // a pre-existing (even unregistered) newName mapping must stay untouched.
        const previous = (step.prev as SignalMapping[])[i];
        const source = renamed && m.sourceKind === 'internal' && previous.signal === oldName && m.signal === newName
          ? { ...m, signal: oldName } : m;
        return { ...toStoredMapping(source, root, registry!, store), signal: m.signal };
      }));
      edit = { ...step, nodePath, componentType: 'PlacementMeta', field: 'signalMappings',
        value: stored(step.value, true), prev: stored(step.prev) };
    } else {
      if (!edit.doc) continue;
      target = edit.doc === 'overlay' ? (env.docs.overlay ?? env.docs.model) : env.docs.model;
    }
    // A viewer-only session still renames the process image and planner below.
    if (!target && !env.docs.model && !env.docs.overlay) continue;
    if (!target) return { reason: 'No document is open to write the rename into.' };
    // Two roles on the same RvDocument are ONE transaction.
    const same = [...docSteps.keys()].find((t) => t.document === target.document);
    const key = same ?? target;
    const list = docSteps.get(key) ?? [];
    list.push(edit);
    docSteps.set(key, list);
  }
  for (const t of docSteps.keys()) {
    if (t.document.transactionOpen) return { reason: `The document "${t.document.name}" is busy.` };
  }
  const plc = env.plc === undefined ? getSignalRenamePlcAdapter() : env.plc;
  const plcSteps = plan.steps.filter((s) => s.kind === 'plc-program');
  if (plcSteps.length > 0 && !plc) return { reason: 'The PLC programs cannot be written (no PLC).' };
  const connectStep = plan.steps.some((s) => s.kind === 'connect');
  if (connectStep && !env.connect) return { reason: 'CONNECT is not available.' };
  const placedSteps = plan.steps.filter((s) => s.kind === 'placed-mapping');
  if (placedSteps.length > 0 && !env.placed) return { reason: 'The planner is not available.' };
  if (storeOnly.length > 0 && !env.placed?.update) return { reason: 'The planner cannot update bindings.' };
  const historianStep = plan.steps.find((s) => s.kind === 'historian');
  if (historianStep && !env.historian) return { reason: 'The historian is not available.' };
  return { docSteps, storeOnly, plc, plcSteps, connectStep, historianStep };
}
