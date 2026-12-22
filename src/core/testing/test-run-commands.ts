// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { commandRegistry, CommandError, type CommandImpl, type CommandRegistry } from '../hmi/rv-command-registry';
import { loadTestCase, type TestCase } from './rv-test-case';
import { runTests, invalidRunArgs, type RunTestsOptions } from './rv-test-runner';
import { renderConsole, type TestRunReport } from './rv-test-report';
import { testRunClassOf } from './test-run-class';
export interface TestRunArgs {
  cases?: unknown[]; filter?: string; plcTests?: boolean; seed?: number | null; resetBetween?: boolean;
}
const active = new WeakSet<object>();
const loaded = (args: TestRunArgs) => (args.cases ?? []).map(loadTestCase);
/** Bind nested dispatch to the same registry that owns the command. */
export function testRunFor(registry: CommandRegistry): CommandImpl<TestRunArgs, TestRunReport & { console: string }> {
  return {
    enabled(ctx, args) {
      const invalidArgs = invalidRunArgs(args);
      if (invalidArgs) return { reason: invalidArgs };
      if (active.has(ctx.viewer)) return { reason: 'run-active: another test run is active' };
      if (!args || (!args.cases?.length && args.plcTests !== true)) return { reason: 'nothing to run' };
      const results = loaded(args);
      const index = results.findIndex(r => !r.ok);
      const invalid = results[index];
      if (invalid && !invalid.ok) return { reason: `case ${index}: ${invalid.errors[0].message}`,
        details: { index, errors: invalid.errors } };
      return true;
    },
    async run(ctx, args) {
      // Reserve before lazy joins so concurrent dispatches refuse in enabled().
      if (active.has(ctx.viewer)) throw new CommandError('run-active: another test run is active');
      active.add(ctx.viewer);
      try {
        const cases: TestCase[] = loaded(args).map(r => {
          if (!r.ok) throw new CommandError(r.errors[0].message);
          return r.testCase;
        });
        const { commandClassOf } = await import('../../plugins/mcp-bridge/rv-mcp-tool-class');
        const ceiling = testRunClassOf({ ...args, cases }, id => {
          const desc = registry.get(id);
          return desc ? commandClassOf(desc) : undefined;
        }, 'destructive');
        let replayMacro: RunTestsOptions['replayMacro'];
        try {
          const replay = await import('../../plugins/mcp-bridge/rv-mcp-macro-replay');
          if (replay.hasMacroEditor(ctx.viewer)) replayMacro = (name, options) => replay.replayMacro(ctx.viewer, name, options);
        } catch { /* An absent editor chunk is the headless case. */ }
        const report = await runTests({ ...args, cases, viewer: ctx.viewer, registry,
          origin: ctx.origin ?? 'ui', signal: ctx.signal, ceiling, macroAllowed: true, replayMacro });
        // Normalize optional report fields for transport through JSON.
        return JSON.parse(JSON.stringify({ ...report, console: renderConsole(report) })) as TestRunReport & { console: string };
      } finally { active.delete(ctx.viewer); }
    },
  };
}
export function testListFor(registry: CommandRegistry): CommandImpl<{ cases?: unknown[] }> {
  return {
    enabled: () => true,
    async run(ctx, args) {
      const { commandClassOf } = await import('../../plugins/mcp-bridge/rv-mcp-tool-class');
      const cases = (args?.cases ?? []).map((input, index) => {
        const result = loadTestCase(input);
        if (!result.ok) return { index, valid: false, errors: result.errors, steps: 0, classes: [] };
        const c = result.testCase;
        return { index, name: c.name, valid: true, steps: c.steps.length,
          classes: c.steps.flatMap(s => {
            if (s.kind !== 'do') return [];
            const desc = registry.get(s.do);
            return [desc ? commandClassOf(desc) : 'edit'];
          }) };
      });
      const nodes = ctx.viewer.registry;
      const plcTests = nodes?.getAll('PLCTest').map(entry => {
        const node = nodes.getNode(entry.path);
        return node ? nodes.getPathForNode(node) ?? entry.path : entry.path;
      }) ?? [];
      return { cases, plcTests, macros: [] }; // macros is reserved for future discovery.
    },
  };
}
export const testRun = testRunFor(commandRegistry);
export const testList = testListFor(commandRegistry);
