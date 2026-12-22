// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { McpToolClass } from '../../plugins/mcp-bridge/rv-mcp-tool-class';

const rank: readonly McpToolClass[] = ['read', 'edit', 'sim', 'signal', 'file', 'save', 'destructive'];
const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Price every possible action, including implicit resets; never trust a caller's class. */
export function testRunClassOf(
  args: unknown, classOfCommand: (id: string) => McpToolClass | undefined,
  macroReplayClass: McpToolClass,
): McpToolClass {
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return 'destructive'; }
  }
  if (!object(args) || !Array.isArray(args.cases)) return 'destructive';
  let strictest: McpToolClass = 'read';
  const add = (cls: McpToolClass): void => {
    if (rank.indexOf(cls) > rank.indexOf(strictest)) strictest = cls;
  };
  if ('fuzz' in args) return 'destructive';
  if (args.resetBetween === true) add(classOfCommand('sim.reset') ?? 'edit');
  for (const test of args.cases) {
    if (!object(test) || !Array.isArray(test.steps) || 'fuzz' in test) return 'destructive';
    for (const step of test.steps) {
      if (!object(step)) return 'destructive';
      const kinds = ['do', 'macro', 'check', 'wait'].filter(key => key in step);
      if (kinds.length !== 1) return 'destructive';
      if ('do' in step) {
        if (typeof step.do !== 'string' || !step.do.trim()) return 'destructive';
        add(classOfCommand(step.do) ?? 'edit');
      }
      if ('macro' in step) add(macroReplayClass);
    }
  }
  // plcTests is read-only and adds no stricter contribution.
  return strictest;
}
