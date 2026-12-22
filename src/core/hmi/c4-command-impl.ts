// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2373: the public seam of the CODESYS 4 commands (same pattern as plc.testRun). The public
// core never imports `@rv-private/plc`: a call asks the feature loader for the commercial `plc`
// feature (`command:c4.*`), whose body registers the implementations through `registerC4Impls`.
import { CommandError, type CommandImpl } from './rv-command-registry';

export const C4_UNAVAILABLE = 'unavailable';
type C4Impl = CommandImpl<never, unknown>;
export type C4Impls = Readonly<Record<string, C4Impl | undefined>>;
interface Host { features?: { isDeclared(id: string): boolean; ensure(id: string, trigger: `command:${string}`): Promise<void> } }

const implementations = new WeakMap<object, C4Impls>();

/** Registered by the commercial `plc` feature body for one viewer. Returns the disposer. */
export function registerC4Impls(viewer: object, impls: C4Impls): () => void {
  implementations.set(viewer, impls);
  return () => { if (implementations.get(viewer) === impls) implementations.delete(viewer); };
}

/** The public implementation of one `c4.*` command: gate, ensure the feature, delegate. */
export function c4CommandImpl(id: string): CommandImpl<never, unknown> {
  return {
    enabled(ctx, args) {
      const viewer = ctx.viewer as object & Host;
      if (!viewer?.features?.isDeclared('plc')) return { reason: C4_UNAVAILABLE };
      return implementations.get(viewer)?.[id]?.enabled(ctx, args) ?? true;
    },
    async run(ctx, args) {
      const viewer = ctx.viewer as object & Host;
      if (!viewer?.features?.isDeclared('plc')) throw new Error(C4_UNAVAILABLE);
      await viewer.features.ensure('plc', `command:${id}`);
      if (ctx.isCurrent?.() === false) throw new Error('aborted');
      const impl = implementations.get(viewer)?.[id];
      if (!impl) throw new Error(C4_UNAVAILABLE);
      const enabled = impl.enabled(ctx, args);
      if (enabled !== true) throw new CommandError(enabled.reason, undefined, 'disabled');
      return impl.run(ctx, args);
    },
  };
}
