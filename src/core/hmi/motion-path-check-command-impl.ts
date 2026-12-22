// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { CommandImpl } from './rv-command-registry';
import { MOTION_PATH_CHECK_UNAVAILABLE } from './motion-command-descriptors';

interface Host { features?: { isDeclared(id: string): boolean; ensure(id: string, trigger: `command:${string}`): Promise<void> } }
const implementations = new WeakMap<object, CommandImpl>();
export function registerMotionPathCheckImpl(viewer: object, impl: CommandImpl): () => void {
  implementations.set(viewer, impl);
  return () => { if (implementations.get(viewer) === impl) implementations.delete(viewer); };
}
export const motionPathCheck: CommandImpl = {
  enabled(ctx, args) {
    const viewer = ctx.viewer as object & Host;
    if (!viewer?.features?.isDeclared('plc')) return { reason: MOTION_PATH_CHECK_UNAVAILABLE };
    return implementations.get(viewer)?.enabled(ctx, args) ?? true;
  },
  async run(ctx, args) {
    const viewer = ctx.viewer as object & Host;
    if (!viewer?.features?.isDeclared('plc')) throw new Error(MOTION_PATH_CHECK_UNAVAILABLE);
    await viewer.features.ensure('plc', 'command:motion.path.check');
    if (ctx.isCurrent?.() === false || ctx.signal?.aborted) throw new Error('aborted');
    const impl = implementations.get(viewer);
    if (!impl) throw new Error(MOTION_PATH_CHECK_UNAVAILABLE);
    const enabled = impl.enabled(ctx, args);
    if (enabled !== true) throw new Error(enabled.reason);
    return impl.run(ctx, args);
  },
};
