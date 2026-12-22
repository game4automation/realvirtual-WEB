// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, type CommandDescriptor, type CommandRegistry } from './rv-command-registry';

export interface PlcEnsureProgramArgs { code: string; name?: string }
export interface PlcEnsureProgramResult { nodePath: string }

export function plcEnsureProgramDescriptor(): CommandDescriptor<PlcEnsureProgramArgs, PlcEnsureProgramResult> {
  return {
    id: 'plc.ensureProgram', label: 'Create PLC program', undoLabel: 'Create PLC program',
    readOnly: false, scope: 'authoring', macro: true, available: true,
    unavailableReason: 'unavailable: Creating a PLC program needs the commercial virtual PLC',
    argsSchema: { code: 'string', name: 'string' },
    impl: () => import('./plc-ensure-program-command-impl').then(m => m.plcEnsureProgram),
  };
}

export function ensurePlcEnsureProgramCommandRegistered(registry: CommandRegistry = commandRegistry): void {
  if (!registry.get('plc.ensureProgram')) registry.register(plcEnsureProgramDescriptor());
}
