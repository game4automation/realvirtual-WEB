// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { CommandImpl } from './rv-command-registry';
import { MECHANISM_SIZING_UNAVAILABLE } from './mechanism-command-descriptors';
export const MECHANISM_SIZING_FEATURE_ID = 'mechanism-live-forces';
export { MECHANISM_SIZING_UNAVAILABLE };
type SizingImpl = CommandImpl<{ mechanismPath?: string }, Record<string, unknown>>;
interface Host { features?: { isDeclared(id: string): boolean; ensure(id: string, trigger: `command:${string}`): Promise<void> } }
const impls = new WeakMap<object, SizingImpl>();
export function registerMechanismSizingImpl(viewer: object, impl: SizingImpl): () => void {
  impls.set(viewer, impl);
  return () => { if (impls.get(viewer) === impl) impls.delete(viewer); };
}
export const mechanismSizing: SizingImpl = {
  enabled(ctx, args) {
    const viewer = ctx.viewer as object & Host;
    const impl = viewer && impls.get(viewer);
    if (impl) return impl.enabled(ctx, args);
    return viewer?.features?.isDeclared(MECHANISM_SIZING_FEATURE_ID) ? true : { reason: MECHANISM_SIZING_UNAVAILABLE };
  },
  async run(ctx, args) {
    const viewer = ctx.viewer as object & Host;
    if (!viewer?.features?.isDeclared(MECHANISM_SIZING_FEATURE_ID)) throw new Error(MECHANISM_SIZING_UNAVAILABLE);
    await viewer.features.ensure(MECHANISM_SIZING_FEATURE_ID, 'command:mechanism.sizing');
    const impl = impls.get(viewer);
    if (!impl) throw new Error(MECHANISM_SIZING_UNAVAILABLE);
    const enabled = impl.enabled(ctx, args);
    if (enabled !== true) throw new Error(enabled.reason);
    return impl.run(ctx, args);
  },
};
