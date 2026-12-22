// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { CommandImpl } from './rv-command-registry';
import { PLC_TEST_UNAVAILABLE, type PlcTestArgs } from './plc-test-command';
type TestImpl = CommandImpl<PlcTestArgs, unknown>;
interface Host { features?: { isDeclared(id: string): boolean; ensure(id: string, trigger: `command:${string}`): Promise<void> } }
const implementations = new WeakMap<object, TestImpl>();
export function registerPlcTestImpl(viewer: object, impl: TestImpl): () => void {
  implementations.set(viewer, impl);
  return () => { if (implementations.get(viewer) === impl) implementations.delete(viewer); };
}
export const plcTestRun: TestImpl = {
  enabled(ctx, args) {
    const viewer = ctx.viewer as object & Host;
    if (!viewer?.features?.isDeclared('plc')) return { reason: PLC_TEST_UNAVAILABLE };
    return implementations.get(viewer)?.enabled(ctx, args) ?? true;
  },
  async run(ctx, args) {
    const viewer = ctx.viewer as object & Host;
    if (!viewer?.features?.isDeclared('plc')) throw new Error(PLC_TEST_UNAVAILABLE);
    await viewer.features.ensure('plc', 'command:plc.testRun');
    if (ctx.isCurrent?.() === false) throw new Error('aborted');
    const impl = implementations.get(viewer);
    if (!impl) throw new Error(PLC_TEST_UNAVAILABLE);
    const enabled = impl.enabled(ctx, args);
    if (enabled !== true) throw new Error(enabled.reason);
    return impl.run(ctx, args);
  },
};
