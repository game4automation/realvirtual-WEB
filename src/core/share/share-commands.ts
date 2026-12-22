// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { needsTermsForAction, requireTermsForAction, TERMS_REFUSAL } from '../hmi/usage-gate';
import { CommandError } from '../hmi/rv-command-registry';
import { commandRegistry, type CommandRegistry, type CommandImpl } from '../hmi/rv-command-registry';
import { shareRefusal, SHARE_DISABLED_REASON } from './rv-share-setting';
import { requestShareDialog } from './share-dialog-store';
import { isSharedModelExportLocked, SHARED_MODEL_EXPORT_REFUSAL } from './rv-share-store';

const open: CommandImpl<Record<string, never>, { opened: true }> = {
  enabled: () => {
    // plan-2563 F11: a receiver of an export-locked (or demo) model cannot share it again.
    const reason = (isSharedModelExportLocked() ? SHARED_MODEL_EXPORT_REFUSAL : null) ?? shareRefusal();
    return reason ? { reason } : true;
  },
  run: async () => {
    if (needsTermsForAction() && !await requireTermsForAction('Create share link')) throw new CommandError(TERMS_REFUSAL, undefined, 'disabled');
    requestShareDialog();
    return { opened: true };
  },
};

const registered = new WeakSet<CommandRegistry>();
export function ensureShareCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  registry.register({
    id: 'share.open', label: 'Share this model', readOnly: false, toolClass: 'edit',
    scope: 'none', available: true, unavailableReason: SHARE_DISABLED_REASON, argsSchema: {}, macro: false,
    eagerImpl: open, impl: async () => open,
  });
}
