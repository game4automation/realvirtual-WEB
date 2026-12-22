// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2459 Phase 4c: the public seam of `plc.program.export` (same pattern as motion.group.targets). The public core
// never imports private code: a call ensures the commercial `plc` feature (`command:plc.program.export`), whose body
// registers the implementation through `registerPlcProgramExportImpl`.
import { CommandError, type CommandEnabled, type CommandImpl } from './rv-command-registry';
import type { PlcProgramExportArgs, PlcProgramExportResult } from './plc-program-export-command-descriptors';

export const PLC_PROGRAM_EXPORT_UNAVAILABLE = 'unavailable: ST program export needs the commercial virtual PLC';
type ExportImpl = CommandImpl<PlcProgramExportArgs, PlcProgramExportResult>;
interface Host { features?: { isDeclared(id: string): boolean; ensure(id: string, trigger: `command:${string}`): Promise<void> } }
const implementations = new WeakMap<object, ExportImpl>();

/** Registered by the commercial `plc` feature body for one viewer. Returns the disposer. */
export function registerPlcProgramExportImpl(viewer: object, impl: ExportImpl): () => void {
  implementations.set(viewer, impl);
  return () => { if (implementations.get(viewer) === impl) implementations.delete(viewer); };
}

/** commands-mcp 1: the rule is stated on the argument, the same string for the button and an agent. */
export function plcProgramExportArgsEnabled(args: unknown): CommandEnabled {
  const path = (args as { programPath?: unknown } | null | undefined)?.programPath;
  return typeof path === 'string' && path.trim() ? true : { reason: 'programPath must name a PLCProgram', kind: 'invalid-args' };
}

export const plcProgramExport: ExportImpl = {
  enabled(ctx, args) {
    const valid = plcProgramExportArgsEnabled(args);
    if (valid !== true) return valid;
    const viewer = ctx.viewer as object & Host;
    if (!viewer?.features?.isDeclared('plc')) return { reason: PLC_PROGRAM_EXPORT_UNAVAILABLE };
    return implementations.get(viewer)?.enabled(ctx, args) ?? true;
  },
  async run(ctx, args) {
    const valid = plcProgramExportArgsEnabled(args);
    if (valid !== true) throw new CommandError(valid.reason, undefined, 'invalid-args');
    const viewer = ctx.viewer as object & Host;
    if (!viewer?.features?.isDeclared('plc')) throw new CommandError(PLC_PROGRAM_EXPORT_UNAVAILABLE, undefined, 'unavailable');
    await viewer.features.ensure('plc', 'command:plc.program.export');
    if (ctx.isCurrent?.() === false) throw new Error('aborted');
    const impl = implementations.get(viewer);
    if (!impl) throw new CommandError(PLC_PROGRAM_EXPORT_UNAVAILABLE, undefined, 'unavailable');
    const enabled = impl.enabled(ctx, args);
    if (enabled !== true) throw new CommandError(enabled.reason, undefined, 'disabled');
    return impl.run(ctx, args);
  },
};
