// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Batch planning primitives. They do not mutate a tree or a document. */
import type { Object3D } from 'three';
import { isSignalNameTaken, resolveSignalName } from './rv-signal-construction';
import { instanceScopePrefixResolver, scopeSignalName } from './rv-instance-scope';
import { instanceScopeWithSubstitution } from './rv-instance-scope-edit';
import { computeSignalRenameMoves, type SignalRenameTrigger } from './rv-signal-rename-trigger';
import { resolveSignalAccessName, signalPlacementScopeNode } from './rv-signal-placement-scope';
import { isReleased } from '../rv-release-gate';
import type { SignalStore } from './rv-signal-store';
import {
  rewriteHistorianSelection, rewriteMetadataContent, rewriteOperatorPanelConfig, rewriteSignalMappings,
  validateSignalRenameName,
  planSignalRename, getSignalRenamePlcAdapter,
  type SignalRenamePlan, type SignalRenameStep, type SignalRenameMapping, type SignalRenameViewerLike, type SignalRenamePlcAdapter,
} from './rv-signal-rename';
import { routeSignalRenameSteps } from './rv-signal-rename-routing';
import type { SignalRenameDocTarget, SignalRenameEnvironment } from './rv-signal-rename-coordinator';
import { PATH_FIELDS, planReferenceRewrite, storedReferenceForm } from './rv-node-path-rewrite.mjs';

export interface SignalRenameBatchPlan {
  /** All pairs are previewed against the same, unchanged gateway configuration. */
  pairs: readonly SignalRenamePlan[];
  trigger?: SignalRenameTrigger;
  blockers?: string[];
}

export { computeSignalRenameMoves } from './rv-signal-rename-trigger';
export type { SignalRenameTrigger, SignalRenameMove } from './rv-signal-rename-trigger';

/** Preview every pair against the original tree and original CONNECT configuration. */
export async function planSignalRenameBatch(
  viewer: SignalRenameViewerLike, trigger: SignalRenameTrigger, env: SignalRenameEnvironment,
): Promise<SignalRenameBatchPlan> {
  const plan: SignalRenameBatchPlan = { pairs: [], trigger: structuredClone(trigger), blockers: [] };
  if (!isReleased('signals.placementLocal')) { plan.blockers!.push('Placement-local signal rename is not released.'); return plan; }
  if (trigger.kind === 'rename-node' && (!trigger.value.trim() || trigger.value.includes('/'))) {
    plan.blockers!.push('A node name must be nonempty and cannot contain "/".'); return plan;
  }
  if (trigger.kind === 'set-field' && trigger.field === 'PrefixNode' && trigger.value !== null
    && (!trigger.value || typeof trigger.value !== 'object' || Array.isArray(trigger.value))) {
    plan.blockers!.push('PrefixNode is a reference field. Pass a reference object, or null to clear it.'); return plan;
  }
  const computed = computeSignalRenameMoves(viewer, trigger);
  plan.blockers!.push(...computed.blockers);
  if (plan.blockers!.length) return plan;
  const rootBefore = viewer.registry?.getNode(trigger.nodePath);
  const heads = [env.docs.model, env.docs.overlay].map(t => JSON.stringify(t?.document.historyHead()));
  const unchanged = () => viewer.registry?.getNode(trigger.nodePath) === rootBefore
    && [env.docs.model, env.docs.overlay].every((t, i) => JSON.stringify(t?.document.historyHead()) === heads[i])
    && JSON.stringify(computeSignalRenameMoves(viewer, trigger)) === JSON.stringify(computed);
  const pairs: SignalRenamePlan[] = [];
  for (const move of computed.moves) {
    const pair = await planSignalRename(viewer, move.owners[0], move.newName, { ...env, plc: null }, { keepLocal: true });
    if (!unchanged()) { plan.blockers!.push('The editing document changed while the scope rename was being planned.'); return plan; }
    pair.owners = move.owners;
    pairs.push(pair);
  }
  plan.pairs = pairs;
  if (trigger.kind === 'rename-node' && pairs.length && viewer.registry) {
    const registry = viewer.registry;
    const markers = new Map<string, Object3D>();
    registry.forEachNode((path, marker) => {
      const reference = marker.userData.realvirtual?.InstanceScope?.PrefixNode;
      if (registry.getPathForNode(marker) === path && storedReferenceForm(reference)?.form === 'path'
        && (typeof reference === 'string' || reference?.type === undefined)) markers.set(path, marker);
    });
    const moves = new Map([[trigger.nodePath, trigger.nodePath.slice(0, trigger.nodePath.lastIndexOf('/') + 1) + trigger.value]]);
    const rewritten = planReferenceRewrite({ moves,
      pathFields: [...PATH_FIELDS, { component: 'InstanceScope', field: 'PrefixNode', shape: 'path' }],
      referrers: [...markers].map(([nodePath, marker]) => ({ nodePath,
        extras: { InstanceScope: { PrefixNode: marker.userData.realvirtual.InstanceScope.PrefixNode } } })),
      resolveOld: query => {
        const marker = markers.get(query.referrerPath);
        const hit = marker && registry.resolveWithStage({ path: query.path }, query.componentType ?? '', marker, { skipNameStages: true });
        const canonical = hit && registry.getPathForNode(hit.node);
        return hit && canonical ? { canonical, stage: hit.stage, spelling: hit.spelling, scopeRootPath: hit.scopeRootPath } : null;
      },
    });
    for (const step of rewritten.steps) pairs[0].steps.push({ kind: 'string-field', write: true, doc: 'model',
      label: 'Scope prefix reference', nodePath: step.oldNodePath, componentType: step.componentType, field: step.field,
      prev: step.prev, value: typeof step.value === 'string'
        ? { type: 'ComponentReference', path: step.value, componentType: '' } : step.value });
    pairs[0].warnings.push(...rewritten.warnings.map(w => w.message));
  }
  const root = viewer.registry?.getNode(trigger.nodePath);
  if (root && pairs.length) {
    const byName = new Map(pairs.map(p => [p.oldName, p.newName]));
    const substitution = trigger.kind === 'rename-node' ? { node: root, name: trigger.value }
      : trigger.field === 'PrefixNode' ? { node: root, prefixNode: trigger.value } : undefined;
    const localName = trigger.kind === 'set-field' && trigger.field === 'Global'
      ? resolveSignalName(root, root.userData.realvirtual?.[trigger.componentType] ?? {}).local : undefined;
    viewer.registry?.forEachNode((path, panel) => {
      if (viewer.registry?.getPathForNode(panel) !== path) return;
      const config = panel.userData.realvirtual?.WebOperatorPanel?.Config;
      if (config === undefined) return;
      const scope = signalPlacementScopeNode(panel) ? instanceScopeWithSubstitution(panel, substitution, instanceScopePrefixResolver(viewer.registry!)) : '';
      const result = rewriteOperatorPanelConfig(config, '', '', raw => {
        const next = byName.get(resolveSignalAccessName(panel, raw));
        if (!next) return raw;
        if (scope && localName && scopeSignalName(scope, localName) === next) return localName;
        if (scopeSignalName(scope, raw) === next) return raw;
        return scope || raw.startsWith('/') || localName ? `/${next}` : next;
      });
      if (result.kind === 'error') plan.blockers!.push(`Operator panel "${path}": ${result.reason}.`);
      else if (result.kind === 'changed') pairs[0].steps.push({ kind: 'operator-panel', write: true, doc: 'model',
        label: panel.name, nodePath: path, componentType: 'WebOperatorPanel', field: 'Config', prev: config, value: result.value });
    });
  }
  const plc = env.plc === undefined ? getSignalRenamePlcAdapter() : env.plc;
  if (plc && root && pairs.length) {
    // Global toggles change binding mode; scope moves preserve local declarations.
    const globalToggle = trigger.kind === 'set-field' && trigger.field === 'Global';
    const options = { keepLocal: !globalToggle, scopeRoot: globalToggle ? signalPlacementScopeNode(root) ?? root : root };
    try {
      if (!plc.planBatchRename) {
        plan.blockers!.push('The PLC adapter must support a folded scope rename before this edit can be applied.');
      } else {
        const result = plc.planBatchRename(viewer.scene, pairs, options);
        plan.blockers!.push(...result.blockers);
        pairs[0].warnings.push(...result.warnings ?? []);
        for (const e of result.edits) pairs[0].steps.push({ kind: 'plc-program', write: true, doc: 'model',
          label: e.programName, nodePath: e.nodePath, componentType: 'PLCProgram', field: 'Code',
          prev: e.prevCode, value: e.nextCode, programName: e.programName });
      }
    } catch (e) { plan.blockers!.push(`The PLC programs could not be checked: ${e instanceof Error ? e.message : String(e)}`); }
  } else if (!plc && pairs.length) {
    let hasPrograms = false;
    viewer.scene?.traverse(node => { if (node.userData.realvirtual?.PLCProgram) hasPrograms = true; });
    if (hasPrograms) plan.blockers!.push('PLC programs are present but the PLC feature is not loaded; open the PLC feature and retry the rename.');
  }
  for (const pair of pairs) for (const kind of Object.keys(pair.counts) as Array<keyof SignalRenamePlan['counts']>) {
    pair.counts[kind] = pair.steps.filter(s => s.kind === kind).reduce((n, s) => n + (s.kind === 'path-reference' ? s.count ?? 1 : 1), 0);
  }
  return plan;
}

export interface SignalRenameBatchField {
  step: SignalRenameStep;
  firstPairIndex: number;
  /** Capture the object before any trigger can change its path. */
  node: Object3D;
}

export interface PreparedSignalRenameBatch {
  sources: Object3D[][];
  documents: Map<SignalRenameDocTarget, SignalRenameBatchField[]>;
  placed: SignalRenameStep[];
  historian?: SignalRenameStep;
  plc: SignalRenamePlcAdapter | null;
  trigger?: { step: SignalRenameTrigger; node: Object3D; target: SignalRenameDocTarget };
}

/** Recheck the complete owner sets, targets and pending moves immediately before execution. */
export function signalRenameBatchRefusal(store: SignalStore, plan: SignalRenameBatchPlan): string | null {
  if (plan.blockers?.length) return plan.blockers.join(' ');
  const sources = new Set(plan.pairs.map(p => p.oldName));
  const targets = new Set<string>();
  if (!plan.pairs.length) return 'The signal rename batch is empty.';
  if (sources.size !== plan.pairs.length) return 'A signal rename batch cannot repeat a source name.';
  for (const p of plan.pairs) {
    if (!p.ok) return p.blockers.join(' ') || 'The signal rename is blocked.';
    const invalid = validateSignalRenameName(p.newName);
    if (invalid) return invalid;
    if (sources.has(p.newName)) return `Rename chains, swaps and cycles are not supported ("${p.oldName}" → "${p.newName}").`;
    if (targets.has(p.newName)) return `Two signals cannot be renamed to "${p.newName}".`;
    targets.add(p.newName);
    if (isSignalNameTaken(store, p.newName)) return `A signal named "${p.newName}" already exists.`;
    if (store.isRenamePending(p.oldName) || store.isRenamePending(p.newName)) return 'Another rename of this signal is in progress.';
    const owners = store.registeredPaths(p.oldName).filter(path => !path.startsWith('__iface__/'));
    const expected = new Set(p.owners);
    const outside = owners.filter(path => !expected.has(path));
    if (outside.length) return `The signal "${p.oldName}" also belongs to nodes outside this batch: ${outside.join(', ')}.`;
    if (owners.length !== expected.size || p.owners.some(path => !owners.includes(path))) {
      return `The owners of "${p.oldName}" changed since the preview — plan the rename again.`;
    }
  }
  return null;
}

/** Fold the next pair onto the current field value, preserving the original undo value. */
function foldStep(previous: SignalRenameStep, next: SignalRenameStep, pair: SignalRenamePlan): SignalRenameStep {
  const { oldName, newName } = pair;
  let value: unknown;
  switch (next.kind) {
    case 'operator-panel': {
      // The next preview already resolved its bindings. Reuse its exact raw
      // spelling changes rather than interpreting /global as a local string.
      const translations = new Map<string, string>();
      const parsed = (v: unknown): unknown => typeof v === 'string' ? JSON.parse(v) : v;
      const collect = (a: unknown, b: unknown): void => {
        if (Array.isArray(a) && Array.isArray(b)) { a.forEach((v, i) => collect(v, b[i])); return; }
        if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return;
        for (const [key, value] of Object.entries(a)) {
          const nextValue = (b as Record<string, unknown>)[key];
          if (key === 'signal' && typeof value === 'string' && typeof nextValue === 'string' && value !== nextValue) translations.set(value, nextValue);
          else collect(value, nextValue);
        }
      };
      collect(parsed(next.prev), parsed(next.value));
      const result = rewriteOperatorPanelConfig(previous.value, oldName, newName, raw => translations.get(raw) ?? raw);
      if (result.kind === 'error') throw new Error(result.reason);
      value = result.kind === 'changed' ? result.value : previous.value;
      break;
    }
    case 'metadata': value = rewriteMetadataContent(String(previous.value), oldName, newName).value; break;
    case 'signal-link':
    case 'placed-mapping': value = rewriteSignalMappings(previous.value as SignalRenameMapping[], oldName, newName,
      pair.steps.some(s => s.kind === 'connect')) ?? previous.value; break;
    case 'historian': value = rewriteHistorianSelection(previous.value as string[], oldName, newName) ?? previous.value; break;
    // The PLC adapter must fold its declarations with their resolved program context.
    // Until it supplies that result, refusing is safer than overwriting either edit.
    case 'plc-program': throw new Error('The PLC adapter must provide one folded edit per program for a multi-signal rename.');
    default: throw new Error(`More than one rename writes ${next.componentType}.${next.field}.`);
  }
  return { ...previous, value };
}

/** Route first, then fold by document and object identity, never by display name. */
export function prepareSignalRenameBatch(
  viewer: SignalRenameViewerLike, env: SignalRenameEnvironment, plan: SignalRenameBatchPlan, store: SignalStore,
): PreparedSignalRenameBatch | { reason: string } {
  const documents = new Map<SignalRenameDocTarget, SignalRenameBatchField[]>();
  const sources: Object3D[][] = [];
  const placed: SignalRenameStep[] = [];
  let historian: SignalRenameStep | undefined;
  let plc: SignalRenameEnvironment['plc'] = null;
  try {
    let trigger: PreparedSignalRenameBatch['trigger'];
    if (plan.trigger) {
      const step = plan.trigger, node = viewer.registry?.getNode(step.nodePath), target = env.docs.model;
      if (!node || !target) return { reason: 'No document is open to write the scope edit into.' };
      if (step.kind === 'rename-node' && !target.renameNode) return { reason: 'This document cannot rename a placement.' };
      if (step.kind === 'set-field' && step.unset && !target.unsetField) return { reason: 'This document cannot reset a scope field.' };
      const current = step.kind === 'rename-node' ? node.name : target.readField(step.nodePath, step.componentType, step.field);
      if (JSON.stringify(current) !== JSON.stringify(step.prev)) return { reason: 'The scope edit target changed since the preview.' };
      trigger = { step, node, target };
      documents.set(target, []);
    }
    for (const [pairIndex, pair] of plan.pairs.entries()) {
      const nodes = pair.owners.map(path => viewer.registry?.getNode(path));
      if (nodes.some(node => !node)) return { reason: 'A moving signal owner is no longer available.' };
      sources.push(nodes as Object3D[]);
      const routed = routeSignalRenameSteps(viewer, env, pair, store);
      if ('reason' in routed) return routed;
      plc = routed.plc;
      for (const [target, steps] of routed.docSteps) {
        const key = [...documents.keys()].find(t => t.document === target.document) ?? target;
        const fields = documents.get(key) ?? [];
        for (const step of steps) {
          const node = viewer.registry?.getNode(step.nodePath!);
          if (!node) return { reason: `The rename target "${step.nodePath}" is no longer available.` };
          // A preview cannot overwrite an edit made while CONNECT was being checked.
          const current = target.readField(step.nodePath!, step.componentType!, step.field!);
          const preview = step.kind === 'placed-mapping' ? pair.steps.find(s => s.kind === 'placed-mapping' && s.placedId === step.placedId)?.prev : step.prev;
          if (JSON.stringify(current) !== JSON.stringify(preview)) {
            return { reason: `The field ${step.componentType}.${step.field} of "${step.nodePath}" changed since the preview.` };
          }
          const prev = fields.find(f => f.node === node && f.step.componentType === step.componentType && f.step.field === step.field);
          if (prev) prev.step = foldStep(prev.step, step, pair);
          else fields.push({ node, firstPairIndex: pairIndex,
            step: { ...step, prev: structuredClone(step.prev), value: structuredClone(step.value) } });
        }
        documents.set(key, fields);
      }
      for (const step of routed.storeOnly) {
        const i = placed.findIndex(s => s.placedId === step.placedId);
        if (i < 0) placed.push({ ...step, prev: structuredClone(step.prev), value: structuredClone(step.value) });
        else placed[i] = foldStep(placed[i], step, pair);
      }
      if (routed.historianStep) historian = historian
        ? foldStep(historian, routed.historianStep, pair) : { ...routed.historianStep };
    }
    return { sources, documents, placed, historian, plc, ...(trigger ? { trigger } : {}) };
  } catch (e) { return { reason: e instanceof Error ? e.message : String(e) }; }
}
