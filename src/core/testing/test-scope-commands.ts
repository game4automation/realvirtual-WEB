// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { CommandImpl } from '../hmi/rv-command-registry';
import { testScopeOf, type TestScopeEndResult } from './rv-test-scope';

export const testScopeBegin: CommandImpl<{ name?: string }, { token: string; name: string; previousLeftovers: TestScopeEndResult['leftovers'] }> = {
  enabled: ({ viewer }, args) => {
    if (!viewer) return { reason: 'No viewer.' };
    const scope = testScopeOf(viewer);
    if (scope.isClosing) return { reason: 'The previous test scope is still closing.' };
    if (scope.isOpen) return { reason: 'A test scope is already open: another run is active. End it with test.scope.end first.' };
    if (args?.name !== undefined && typeof args.name !== 'string') return { reason: 'name must be a string.' };
    const name = args?.name === undefined ? 'test' : args.name.trim();
    if (!name || name.length > 120) return { reason: 'name must contain 1 to 120 characters after trimming.' };
    return true;
  },
  run: ({ viewer }, args) => {
    const name = args?.name === undefined ? 'test' : args.name.trim();
    const scope = testScopeOf(viewer);
    const previousLeftovers = scope.lastEnd?.leftovers ?? [];
    return { token: scope.begin(name), name, previousLeftovers };
  },
};

export const testScopeEnd: CommandImpl<{ token: string }, TestScopeEndResult> = {
  enabled: ({ viewer }, args) => {
    if (typeof args?.token !== 'string') return { reason: 'token is required and must be a string.' };
    if (!viewer) return { reason: 'No viewer.' };
    const scope = testScopeOf(viewer);
    if (!scope.isOpen) {
      const last = scope.lastEnd;
      const detail = last && (last.reason === 'model-cleared' || last.reason === 'pagehide')
        ? ` ended by ${last.reason}; ${last.leftovers.length} leftovers.` : '';
      return { reason: `No test scope is open.${detail}` };
    }
    if (!scope.owns(args.token)) return { reason: 'The token does not belong to the open test scope.' };
    return true;
  },
  run: async ({ viewer }, args) => await testScopeOf(viewer).end(args.token),
};
