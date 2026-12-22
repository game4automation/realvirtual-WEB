// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { robotAddress, robotInput } from './robot-path-command-resolution';
import { CommandError, type CommandImpl } from './rv-command-registry';
export interface PlcNamePresentationArgs { target: string }
const implementations = new WeakMap<object, CommandImpl<PlcNamePresentationArgs>>();
/** The Commercial feature supplies its form only after activation. */
export function registerPlcNamePresentation(viewer: object, impl: CommandImpl<PlcNamePresentationArgs>): () => void {
  implementations.set(viewer, impl);
  return () => { if (implementations.get(viewer) === impl) implementations.delete(viewer); };
}
export const ikTargetNameForPlc: CommandImpl<PlcNamePresentationArgs> = {
  enabled(ctx, args) {
    const impl = implementations.get(ctx.viewer);
    if (!impl) return { reason: 'PLC point naming is unavailable' };
    const hit = robotInput(ctx.viewer.registry, args?.target);
    return 'error' in hit ? { reason: hit.error } : impl.enabled(ctx, { target: hit.address });
  },
  run(ctx, args) {
    const impl = implementations.get(ctx.viewer);
    if (!impl) throw new CommandError('PLC point naming is unavailable', undefined, 'unavailable');
    return impl.run(ctx, { target: robotAddress(ctx.viewer.registry, args.target) });
  },
};
