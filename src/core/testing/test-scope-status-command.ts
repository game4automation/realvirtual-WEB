// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { CommandImpl } from '../hmi/rv-command-registry';
import { activeTestFaultNames } from './test-fault-state';
import { testScopeOf, type TestScopeEndResult } from './rv-test-scope';
import type { SignalValue } from '../../interfaces/base-industrial-interface';

export const testScopeStatus: CommandImpl<Record<string, never>, {
  faults: string[]; open: boolean; lastEnd: Omit<TestScopeEndResult, 'name'> | null; forced: { name: string; value: SignalValue }[];
}> = {
  enabled: ({ viewer }) => !viewer ? { reason: 'No viewer.' } : true,
  run: ({ viewer }) => {
    const scope = testScopeOf(viewer);
    const last = scope.lastEnd;
    const lastEnd = last ? { reason: last.reason, reverted: last.reverted, leftovers: last.leftovers } : null;
    return { open: scope.isOpen, lastEnd, faults: activeTestFaultNames(viewer.signalStore),
      forced: [...(viewer.signalStore?.getForced() ?? [])].map(([name, value]) => ({ name, value })) };
  },
};
