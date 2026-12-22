// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Open command seam; the Commercial PLC body supplies execution on demand.
import type { CommandContext, CommandImpl } from './rv-command-registry';
import type { Object3D } from 'three';
import { CommandError } from './rv-command-registry';
import { isReleased } from '../rv-release-gate';
import { isStIdentifier, suggestStIdentifier } from '../engine/rv-st-identifier';
import { robotInput } from './robot-path-command-resolution';
import { addressedPoint, stBindingDocument, stPointPlacementRefusal } from './ik-target-bind-st-command';
import { robotPointDocumentRefusal } from './robot-point-document-gate';
import { runLeaseBlocker } from './rv-run-lease';
import { componentMutationRefusal } from '../rv-view-lock-policy';

export interface GenerateIkPathStArgs { path: string; name?: string }
export interface GenerateIkPathStResult {
  documentId: string; programAddress: string; programPath: string; programName: string;
  createdLibraries: string[]; createdBindings: string[]; active: false;
  requiresOwnership: { group: string; owner: unknown };
}
type Impl = CommandImpl<GenerateIkPathStArgs, GenerateIkPathStResult>;
const implementations = new WeakMap<object, Impl>();
export function registerIkPathGenerateStImpl(viewer: object, impl: Impl): () => void {
  implementations.set(viewer, impl);
  return () => { if (implementations.get(viewer) === impl) implementations.delete(viewer); };
}

/** Shared admission for enabled, macro preparation and the private transaction. */
export function resolveGenerateStArgs(ctx: Pick<CommandContext, 'viewer'>, args: GenerateIkPathStArgs): GenerateIkPathStArgs {
  if (!isReleased('robot.pointBinding')) throw new CommandError('unavailable: ST generation is an internal development feature', undefined, 'unavailable');
  const registry = ctx.viewer.registry!, hit = robotInput(registry, args?.path, 'IKPath');
  if ('error' in hit) throw new CommandError(hit.error, { code: hit.code }, 'disabled');
  const { node } = hit;
  if (args.name !== undefined && (typeof args.name !== 'string' || !isStIdentifier(args.name)))
    throw new Error('Enter a valid simple IEC ST program name (reserved words are not allowed).');
  if (!stBindingDocument()) throw new Error('No saveable document is open.');
  const reason = runLeaseBlocker()?.reason ?? componentMutationRefusal() ?? robotPointDocumentRefusal();
  if (reason) throw new Error(reason);
  const placement = stPointPlacementRefusal(registry, node);
  if (placement) throw new Error(placement);
  for (let parent: Object3D | null = node; parent; parent = parent.parent) {
    if (parent.userData.realvirtual?.LayoutObject?.Locked === true) throw new Error(`LayoutObject '${parent.name}' is locked.`);
  }
  return { path: registry.getAddressForNode(node)!, name: args.name ?? suggestStIdentifier(`${node.name}_ST`, 'Path_ST') };
}

export const ikPathGenerateSt: Impl = {
  enabled(ctx, args) {
    try {
      const resolved = resolveGenerateStArgs(ctx, args);
      if (!implementations.has(ctx.viewer) && !ctx.viewer.features?.isDeclared?.('plc'))
        return { reason: 'unavailable: ST generation needs the commercial virtual PLC' };
      return implementations.get(ctx.viewer)?.enabled(ctx, resolved) ?? true;
    } catch (error) { return { reason: error instanceof Error ? error.message : String(error),
      ...(error instanceof CommandError && (error.kind === 'refused' || error.kind === 'invalid-args') ? { kind: error.kind } : {}) }; }
  },
  resolveArgs: resolveGenerateStArgs,
  recordedArgs: (stored, value) => ({ ...stored, name: value.programName }),
  async run(ctx, input) {
    const args = resolveGenerateStArgs(ctx, input), registry = ctx.viewer.registry, document = stBindingDocument();
    const node = addressedPoint(registry!, args.path);
    if (ctx.viewer.features?.isDeclared?.('plc')) await ctx.viewer.features.ensure('plc', 'command:ik.path.generateSt');
    if (ctx.isCurrent?.() === false || ctx.viewer.registry !== registry || stBindingDocument() !== document
      || addressedPoint(registry!, args.path) !== node) throw new CommandError('Document or path changed while loading the PLC', undefined, 'stale');
    const impl = implementations.get(ctx.viewer);
    if (!impl) throw new CommandError('unavailable: ST generation needs the commercial virtual PLC', undefined, 'unavailable');
    return impl.run(ctx, args);
  },
};
