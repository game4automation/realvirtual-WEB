// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { CommandRegistry } from '../hmi/rv-command-registry';
import type { McpToolClass } from '../../plugins/mcp-bridge/rv-mcp-tool-class';
import type { TestCase, TestCaseError } from './rv-test-case';
import { TEST_BOUNDED_COMMANDS } from './test-bounded-commands';

/** Second policy guard, before any runner mutation; CONNECT owns authorization. */
export async function validateTestCaseCommands(testCase: TestCase, opts: {
  registry: CommandRegistry; ceiling: McpToolClass; macroAllowed: boolean;
}): Promise<TestCaseError[]> {
  // The existing class helper imports bridge dispatch code. Keep that graph lazy.
  const { commandClassOf, CLASS_RANK } = await import('../../plugins/mcp-bridge/rv-mcp-tool-class');
  const errors: TestCaseError[] = [];
  testCase.steps.forEach((step, stepIndex) => {
    const error = (code: string, field: string, message: string): void => {
      errors.push({ code, message, stepIndex, path: `/steps/${stepIndex}/${field}` });
    };
    const exceeds = (cls: McpToolClass): boolean => CLASS_RANK.indexOf(cls) > CLASS_RANK.indexOf(opts.ceiling);
    if (step.kind === 'do') {
      const desc = opts.registry.get(step.do);
      if (!desc) { error('unknown-command', 'do', `Unknown command: ${step.do}`); return; }
      if (desc.cancellable !== true && !TEST_BOUNDED_COMMANDS.includes(step.do)) {
        error('unbounded-command', 'do', `Command has no guaranteed execution end: ${step.do}`);
      }
      if (exceeds(commandClassOf(desc))) error('class-exceeds', 'do', `Command exceeds ${opts.ceiling}: ${step.do}`);
    } else if (step.kind === 'macro') {
      if (!opts.macroAllowed || exceeds('destructive')) error('class-exceeds', 'macro', 'Macro requires destructive class authorization.');
    } else if (step.kind === 'check' && 'query' in step.check) {
      if (opts.registry.get(step.check.query)?.readOnly !== true) {
        error('query-not-readonly', 'check/query', `Query must name a read-only command: ${step.check.query}`);
      }
    }
  });
  return errors;
}
