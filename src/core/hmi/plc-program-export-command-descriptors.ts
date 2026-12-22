// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2459 Phase 4c: open descriptor of the ST program export (tier-boundary 6). The text is produced by the
// commercial `plc` feature, reached through the lazy seam `plc-program-export-command-impl.ts`.
import { commandRegistry, type CommandDescriptor, type CommandRegistry } from './rv-command-registry';
import { isReleased } from '../rv-release-gate';

export const PLC_PROGRAM_EXPORT_GATE = 'plc.program.export';
/** Gate off (stage development): the command answers `unavailable` without loading anything. */
export const PLC_PROGRAM_EXPORT_GATE_UNAVAILABLE = 'unavailable: ST program export is in development (gate plc.program.export)';

export interface PlcProgramExportArgs { programPath: string }
/** One `.st` file: header comment, the program sources unchanged, then the data. */
export interface PlcProgramExportResult { fileName: string; text: string; warnings: string[] }

export function plcProgramExportDescriptor(): CommandDescriptor<PlcProgramExportArgs, PlcProgramExportResult> {
  return {
    id: 'plc.program.export', label: 'Export ST', readOnly: true, toolClass: 'read', scope: 'none', macro: false,
    available: true, availableNow: () => isReleased(PLC_PROGRAM_EXPORT_GATE), unavailableReason: PLC_PROGRAM_EXPORT_GATE_UNAVAILABLE,
    // programPath: the PLCProgram node. Answer { fileName, text, warnings[] }; writes no signal and no document.
    argsSchema: { programPath: 'string' },
    impl: () => import('./plc-program-export-command-impl').then(m => m.plcProgramExport),
  };
}

const registered = new WeakSet<CommandRegistry>();
export function ensurePlcProgramExportCommandRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  if (!registry.get('plc.program.export')) registry.register(plcProgramExportDescriptor());
}
