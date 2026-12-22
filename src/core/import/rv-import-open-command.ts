// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { commandRegistry, CommandError, type CommandImpl, type CommandRegistry } from '../hmi/rv-command-registry';
import type { RVViewer } from '../rv-viewer';

const unavailableReason = 'The import dialog is unavailable.';

function importDialog(viewer: RVViewer) {
  if (viewer.isPluginDisabled?.('unified-import')) return undefined;
  return viewer.getPlugin?.<{ id: string; openDialog(): void }>('unified-import');
}

/** Keep discovery independent of the dialog body and resolve the provider on this viewer. */
export function ensureImportOpenCommandRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registry.get('import.open')) return;
  const impl: CommandImpl = {
    enabled: ({ viewer }) => importDialog(viewer) ? true : { reason: unavailableReason },
    refusalResult: () => ({ ok: false, kind: 'unavailable', reason: unavailableReason }),
    async run({ viewer, isCurrent }) {
      await viewer.features.ensureForTrigger('command:import.open');
      if (isCurrent?.() === false) throw new CommandError('Document changed while loading import providers.', undefined, 'stale');
      const dialog = importDialog(viewer);
      if (!dialog) throw new CommandError(unavailableReason, undefined, 'unavailable');
      dialog.openDialog();
      return { requested: true };
    },
  };
  registry.register({
    id: 'import.open', label: 'Open import dialog', argsSchema: {}, scope: 'none',
    readOnly: false, toolClass: 'edit', macro: false, available: true, unavailableReason,
    eagerImpl: impl, impl: async () => impl,
  });
}
