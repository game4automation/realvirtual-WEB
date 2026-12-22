// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { robotInput } from './robot-path-command-resolution';
import type { CommandImpl } from './rv-command-registry';
import { ikEditStore } from './ik-edit-store';
import { popoverStore } from './popover-store';

export const robotPointParametersCommand: CommandImpl<{ targetPath: string; on?: boolean }, { open: boolean }> = {
  enabled: (ctx, a) => {
    if (a?.on != null && typeof a.on !== 'boolean') return { reason: 'on must be a boolean' };
    const hit = robotInput(ctx.viewer.registry, a?.targetPath);
    if ('error' in hit) return { reason: hit.error };
    return ikEditStore.isActiveFor(ctx.viewer, hit.path) ? true : { reason: 'Select an active path point' };
  },
  run: (ctx, a) => {
    const enabled = robotPointParametersCommand.enabled(ctx, a);
    if (enabled !== true) throw new Error(enabled.reason);
    const request = popoverStore.getSnapshot();
    const open = a.on ?? !(request?.id === 'ik-target' && request.anchor === 'toolbar');
    if (open) popoverStore.show({ id: 'ik-target', anchor: 'toolbar', title: 'Edit parameters' });
    else popoverStore.hide('ik-target');
    return { open };
  },
};
