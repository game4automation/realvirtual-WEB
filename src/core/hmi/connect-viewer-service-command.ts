// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { CommandImpl } from './rv-command-registry';
import { getConnectSnapshot } from './connect-store';
import { connectRestJson } from './connect-rest';

export interface ViewerServiceSetArgs {
  action: 'start' | 'stop';
  project?: string;
  document?: string;
  performance?: 'low' | 'high' | 'realtime';
  trustProjectCode?: boolean;
}

export const connectViewerServiceSetImpl: CommandImpl<ViewerServiceSetArgs, unknown> = {
  enabled: (_ctx, args) => {
    if (getConnectSnapshot().state !== 'connected') return { reason: 'Not connected to a CONNECT gateway.' };
    if (args?.action !== 'start' && args?.action !== 'stop') return { reason: 'action must be start or stop' };
    if (args.performance !== undefined && !['low', 'high', 'realtime'].includes(args.performance)) {
      return { reason: 'performance must be low, high or realtime' };
    }
    if (args.trustProjectCode !== undefined && typeof args.trustProjectCode !== 'boolean') {
      return { reason: 'trustProjectCode must be a boolean' };
    }
    for (const key of ['project', 'document'] as const) {
      if (args[key] !== undefined && (typeof args[key] !== 'string' || !args[key]!.trim())) {
        return { reason: `${key} must be a non-empty string` };
      }
    }
    return true;
  },
  run: async (_ctx, args) => {
    try {
      const { action, project, document, performance, trustProjectCode } = args;
      return await connectRestJson(`${getConnectSnapshot().serverUrl}/web/service`, {
        method: 'POST', body: JSON.stringify({ action, project, document, performance, trustProjectCode }),
      });
    } catch (error) {
      throw new Error(`CONNECT could not change headless mode: ${error instanceof Error ? error.message : 'Gateway unreachable'}`);
    }
  },
};
