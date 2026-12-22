// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, type CommandDescriptor, type CommandRegistry } from './rv-command-registry';

export interface FmuAttachArgs { path: string; relPath: string }
export function fmuAttachDescriptor(): CommandDescriptor<FmuAttachArgs, { componentType: string }> {
  return {
    id: 'fmu.attach', label: 'Attach FMU', undoLabel: 'Attach FMU',
    readOnly: false, scope: 'editor', macro: true, available: true,
    unavailableReason: 'FMU attachment is unavailable', argsSchema: { path: 'string', relPath: 'string' },
    impl: () => import('./fmu-attach-command-impl').then(m => m.fmuAttach),
  };
}
export function ensureFmuAttachCommandRegistered(registry: CommandRegistry = commandRegistry): void {
  if (!registry.get('fmu.attach')) registry.register(fmuAttachDescriptor());
}
