// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { commandRegistry, type CommandRegistry } from '../rv-command-registry';

export interface MeshExportArgs {
  format: 'glb' | 'obj' | 'stl' | 'ply' | 'usdz' | '3mf';
  scope?: 'document' | 'selection' | 'node';
  address?: string;
  unit?: 'mm' | 'm';
  upAxis?: 'z' | 'y';
  decimate?: { maxErrorMm: number } | null;
  includeExtras?: boolean;
  fileName?: string;
  target?: 'download' | 'project';
}

/** Open metadata; the dispatch adapter and optional implementation load on use. */
export function ensureMeshExportCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registry.get('export.mesh')) return;
  registry.register<MeshExportArgs, unknown>({
    id: 'export.mesh', label: 'Export mesh', scope: 'none', readOnly: false, toolClass: 'file',
    // This capability means this gateway's allowlist classifies export.mesh and editor.importSimReady as file-class.
    gatewayCapability: 'meshExportCommandClass',
    available: true, unavailableReason: 'Mesh export is unavailable in this build.', cancellable: true,
    argsSchema: { format: 'string', scope: 'string', address: 'string', unit: 'string', upAxis: 'string',
      decimate: 'object', includeExtras: 'boolean', fileName: 'string', target: 'string' },
    impl: async () => (await import('./mesh-export-dispatch')).meshExportDispatch,
  });
}
