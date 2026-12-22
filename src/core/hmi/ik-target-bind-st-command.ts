// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { isReleased } from '../rv-release-gate';
import type { Object3D } from 'three';
import type { NodeRegistry } from '../engine/rv-node-registry';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import { robotInput } from './robot-path-command-resolution';
import { parseNodeAddress } from '../engine/rv-node-id';
import { relativeAddress } from '../engine/rv-reference-writer';
import { robotsForIKSelection } from '../engine/rv-ik-path';
import { robotPointDocumentRefusal } from './robot-point-document-gate';
import { refuseComponentWithoutBakeLocation } from '../engine/rv-placed-content';
import { guardReferenceOp, ReferenceGuardError, type ReferenceGuardVerdict } from '../ops/rv-reference-guard';
import { isStPointName, uniqueStIdentifier } from '../engine/rv-st-identifier';
import { canonicalMotionTargetVariable, suggestMotionTargetVariable } from '../engine/rv-st-point-variable';
import { getActiveEditTarget, getActivePersistenceTarget } from './rv-edit-target';
import { getSceneStore } from './scene/scene-store-ref';
import { requestInspectorFieldReveal } from './inspector-field-touch';
import { CommandError, type CommandContext, type CommandEnabled, type CommandImpl } from './rv-command-registry';
import { runLeaseBlocker } from './rv-run-lease';
import { componentMutationRefusal } from '../rv-view-lock-policy';
import { ikPointBindingUsages } from '../engine/rv-ik-point-binding';

export interface OpenStBindingArgs { target: string }
export interface BindToStArgs extends OpenStBindingArgs {
  group?: string;
  variable?: string;
  /** Resolved preservation snapshot for repeatable preparation/macros, including unresolved references. */
  preservedGroup?: { value: unknown };
}
interface GroupRelation {
  node: Object3D;
  Kind: string;
  resolveKinematics(registry: NodeRegistry): { robot: RVRobotIK | null; pending: boolean };
}
const implementations = new WeakMap<object, CommandImpl<BindToStArgs>>();
export function registerIKTargetBindStImpl(viewer: object, impl: CommandImpl<BindToStArgs>): () => void {
  implementations.set(viewer, impl);
  return () => { if (implementations.get(viewer) === impl) implementations.delete(viewer); };
}
export function addressedPoint(registry: NodeRegistry, address: string): Object3D | null {
  if (typeof address !== 'string' || !address.includes('#')) return null;
  const { occurrence, nodeId } = parseNodeAddress(address);
  return registry.getNodeByAddress(nodeId, occurrence);
}
export function hasStBinding(node: Object3D): boolean { return !!node.userData.realvirtual?.MotionTarget; }

/** The structural guard supplies the same named refusal at every placement depth, including Descend. */
export function stPointPlacementVerdict(registry: NodeRegistry, node: Object3D): Extract<ReferenceGuardVerdict, { ok: false }> | undefined {
  const nodePath = registry.getPathForNode(node)!;
  const verdict = guardReferenceOp({ id: 'preflight', ts: 0, schemaV: 1, kind: 'addComponent',
    nodePath, componentType: 'MotionTarget', fields: {} }, () => {
    let reference: Object3D | null = null;
    if (registry.contentRootIdOf(node)) reference = node;
    for (let parent = node.parent; parent; parent = parent.parent) if (registry.isReferenceNode(parent)) reference = parent;
    return { reference };
  });
  return verdict.ok ? undefined : verdict;
}

/** Text-only compatibility for view gates; write commands keep the full verdict. */
export function stPointPlacementRefusal(registry: NodeRegistry, node: Object3D): string | undefined {
  return stPointPlacementVerdict(registry, node)?.message;
}

function pointRefusal(ctx: CommandContext, a: OpenStBindingArgs): string | undefined {
  const hit = robotInput(ctx.viewer.registry, a?.target);
  if ('error' in hit) return hit.error;
}

// Keep addressedPoint strict for PLC internals. Only command input accepts paths.
function commandPoint(registry: NodeRegistry, input: string): Object3D {
  const hit = robotInput(registry, input);
  if ('error' in hit) throw new CommandError(hit.error, { code: hit.code }, 'disabled');
  return hit.node;
}

function basicRefusal(ctx: CommandContext, a: BindToStArgs): string | Extract<ReferenceGuardVerdict, { ok: false }> | undefined {
  const lease = runLeaseBlocker();
  if (lease) return lease.reason;
  const restricted = componentMutationRefusal();
  if (restricted) return restricted;
  const invalidPoint = pointRefusal(ctx, a);
  if (invalidPoint) return invalidPoint;
  const registry = ctx.viewer.registry!, node = commandPoint(registry, a.target);
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.userData.realvirtual?.LayoutObject?.Locked === true)
      return `LayoutObject ${registry.getPathForNode(parent) ?? parent.name} is locked`;
  }
  const save = robotPointDocumentRefusal();
  if (save) return save;
  const persistence = getActivePersistenceTarget();
  if (persistence !== 'asset' && persistence !== 'scene') return 'The document is not saveable';
  if (!stBindingDocument()) return 'No saveable document is open';
  return stPointPlacementVerdict(registry, node)
    ?? refuseComponentWithoutBakeLocation(registry, registry.getPathForNode(node)!) ?? undefined;
}

/** Pure public relation reads keep macro preparation synchronous even before PLC activation.
 * Only the registered PLC implementation may create the component. */
export function resolveBindToStArgs(ctx: CommandContext, a: BindToStArgs): BindToStArgs {
  const reason = basicRefusal(ctx, a);
  if (reason && typeof reason !== 'string') throw new ReferenceGuardError(reason);
  if (reason) throw new CommandError(reason, undefined, 'disabled');
  const registry = ctx.viewer.registry!, node = commandPoint(registry, a.target);
  const existing = node.userData.realvirtual?.MotionTarget;
  let group = a.group;
  let preservedGroup: BindToStArgs['preservedGroup'];
  if (a.preservedGroup && (!existing || group !== undefined))
    throw new CommandError('The stored MotionGroup changed after command preparation', undefined, 'stale');
  if (group === undefined && existing) {
    const value = existing.Group ?? null;
    if (a.preservedGroup && JSON.stringify(a.preservedGroup.value) !== JSON.stringify(value))
      throw new CommandError('The stored MotionGroup changed after command preparation', undefined, 'stale');
    preservedGroup = { value: structuredClone(value) };
  } else if (group === undefined) {
    const robots = robotsForIKSelection(registry, node);
    const matches = robots.length === 1 ? registry.getAll<GroupRelation>('MotionGroup')
      .filter(({ instance }) => { const resolved = instance.resolveKinematics(registry); return instance.Kind === 'Robot' && !resolved.pending && resolved.robot === robots[0]; }) : [];
    group = matches.length === 1 ? registry.getAddressForNode(matches[0].instance.node) ?? '' : '';
  }
  if (group !== undefined) {
    if (group !== '') {
      const hit = robotInput(registry, group, 'MotionGroup');
      if ('error' in hit) throw new CommandError(hit.error, { code: hit.code }, 'disabled');
      group = hit.address;
    }
    // Refuse references that cannot be stored before opening the transaction too.
    storedStGroup(registry, node, group);
  }
  const used = new Set(registry.getAll<{ node: Object3D }>('MotionTarget')
    .filter(({ instance }) => instance.node !== node)
    .map(({ instance }) => canonicalMotionTargetVariable(String(instance.node.userData.realvirtual?.MotionTarget?.Variable ?? ''))));
  let variable = a.variable;
  if (variable === undefined) variable = existing ? String(existing.Variable ?? '')
    : uniqueStIdentifier(suggestMotionTargetVariable(node.name), used);
  if (typeof variable !== 'string') throw new CommandError('Enter a valid ST variable name first.', undefined, 'disabled');
  variable = variable.trim();
  if (variable && !isStPointName(variable)) throw new CommandError('Enter a valid ST variable name first.', undefined, 'disabled');
  if (variable && used.has(canonicalMotionTargetVariable(variable)))
    throw new CommandError(`Variable '${variable}' is already bound to a MotionTarget.`, undefined, 'disabled');
  if (!variable && existing) {
    const refusal = stBindingDocument()!.opRefusal({ id: 'preflight', ts: 0, schemaV: 1, kind: 'removeComponent',
      nodePath: registry.getPathForNode(node)!, componentType: 'MotionTarget', prevFields: existing });
    if (refusal) throw refusal;
  }
  return { target: registry.getAddressForNode(node)!, variable,
    ...(group !== undefined ? { group } : {}), ...(preservedGroup ? { preservedGroup } : {}) };
}

export function bindToStVerdict(ctx: CommandContext, a: BindToStArgs): Exclude<CommandEnabled, true> | undefined {
  try { resolveBindToStArgs(ctx, a); return undefined; }
  catch (error) {
    if (error instanceof ReferenceGuardError) return { reason: error.message, kind: 'refused',
      details: { code: error.code, nodePath: error.nodePath } };
    return { reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Existing text consumers retain their API; execution uses bindToStVerdict. */
export function bindToStRefusal(ctx: CommandContext, a: BindToStArgs): string | undefined {
  return bindToStVerdict(ctx, a)?.reason;
}
export function openStBinding(ctx: CommandContext, node: Object3D): void {
  const path = ctx.viewer.registry?.getPathForNode(node);
  if (!path) return;
  ctx.viewer.selectionManager.select(path);
  ctx.viewer.emit('object-focus', { path, node, openInspector: true });
  requestInspectorFieldReveal(path, 'MotionTarget', 'Variable');
}

/** Viewing an authored binding never requires a saveable document or an owned point. */
export const ikTargetOpenStBinding: CommandImpl<OpenStBindingArgs> = {
  enabled(ctx, args) {
    if (!isReleased('robot.pointBinding')) return { reason: 'unavailable: ST point binding is an internal development feature' };
    const reason = pointRefusal(ctx, args);
    if (reason) return { reason };
    return hasStBinding(commandPoint(ctx.viewer.registry!, args.target)) ? true : { reason: 'This point has no ST binding' };
  },
  resolveArgs(ctx, args) {
    const enabled = this.enabled(ctx, args);
    if (enabled !== true) throw new CommandError(enabled.reason, undefined, 'disabled');
    return { target: ctx.viewer.registry!.getAddressForNode(commandPoint(ctx.viewer.registry!, args.target))! };
  },
  run(ctx, args) {
    const enabled = this.enabled(ctx, args);
    if (enabled !== true) throw new CommandError(enabled.reason, undefined, 'disabled');
    const node = commandPoint(ctx.viewer.registry!, args.target);
    openStBinding(ctx, node);
    return { binding: node.userData.realvirtual.MotionTarget };
  },
};
export function stBindingDocument() {
  const target = getActiveEditTarget();
  return getActivePersistenceTarget() === 'asset' ? target.assetDocument?.document : getSceneStore()?.document;
}
export function storedStGroup(registry: NodeRegistry, node: Object3D, group: string) {
  if (!group) return null;
  const address = relativeAddress(registry.docOccurrenceOf(node) ?? '', group);
  if (!address) throw new CommandError('The MotionGroup is outside the point document', undefined, 'disabled');
  return { type: 'ComponentReference', componentType: 'MotionGroup', address };
}

/** Execution explicitly ensures the feature, then checks the same target and document again. */
async function executePlcName(ctx: CommandContext, input: BindToStArgs) {
  const refusal = bindToStVerdict(ctx, input);
  if (refusal) throw new CommandError(refusal.reason, refusal.details, refusal.kind ?? 'disabled');
  const registry = ctx.viewer.registry!, node = commandPoint(registry, input.target), doc = stBindingDocument();
  const args = resolveBindToStArgs(ctx, input);
  if (ctx.viewer.features?.isDeclared?.('plc')) await ctx.viewer.features.ensure('plc', 'command:ik.target.setPlcName');
  if (ctx.isCurrent?.() === false || ctx.viewer.registry !== registry || addressedPoint(registry, args.target) !== node || stBindingDocument() !== doc)
    throw new CommandError('Document or target changed while loading the PLC', undefined, 'stale');
  const impl = implementations.get(ctx.viewer);
  if (!impl) throw new CommandError('unavailable: ST point binding implementation is unavailable', undefined, 'unavailable');
  return impl.run(ctx, args);
}

/** The existing Commercial field editor may use its owner while the new presentation gate is closed. */
export const ikTargetSetPlcName: CommandImpl<BindToStArgs> = {
  enabled(ctx, a) {
    if (!implementations.has(ctx.viewer) && !ctx.viewer.features?.isDeclared?.('plc')) return { reason: 'unavailable: PLC is not available in this build' };
    return bindToStVerdict(ctx, a) ?? true;
  },
  resolveArgs: resolveBindToStArgs,
  async run(ctx, input) {
    const enabled = this.enabled(ctx, input);
    if (enabled !== true) throw new CommandError(enabled.reason, enabled.details, enabled.kind ?? 'disabled');
    return executePlcName(ctx, input);
  },
};

export const ikTargetStUsages: CommandImpl<OpenStBindingArgs> = {
  enabled(ctx, args) {
    if (!isReleased('robot.pointBinding') || !ctx.viewer.features?.isDeclared?.('plc'))
      return { reason: 'unavailable: ST point usages are not available in this build' };
    const hit = robotInput(ctx.viewer.registry, args?.target);
    if ('error' in hit) return { reason: hit.error };
    return hasStBinding(hit.node) ? true : { reason: 'This point has no ST binding' };
  },
  resolveArgs(ctx, args) {
    const enabled = this.enabled(ctx, args);
    if (enabled !== true) throw new CommandError(enabled.reason, undefined, 'disabled');
    return { target: ctx.viewer.registry!.getAddressForNode(commandPoint(ctx.viewer.registry!, args.target))! };
  },
  async run(ctx, input) {
    const args = this.resolveArgs!(ctx, input);
    const registry = ctx.viewer.registry!, node = addressedPoint(registry, args.target), doc = stBindingDocument();
    await ctx.viewer.features.ensure('plc', 'command:ik.target.stUsages');
    await ctx.viewer.whenSceneReady?.();
    if (ctx.isCurrent?.() === false || ctx.viewer.registry !== registry || addressedPoint(registry, args.target) !== node || stBindingDocument() !== doc)
      throw new CommandError('Document or target changed while loading the PLC', undefined, 'stale');
    return ikPointBindingUsages(registry, node!) ?? { status: 'unverified', usages: [], diagnostics: [{ code: 'source-provider',
      severity: 'warning', message: 'ST point analysis is awaiting the PLC source inventory.' }] };
  },
};
