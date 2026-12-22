// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../rv-viewer';
import { commandRegistry, type CommandRegistry, type CommandOrigin } from '../hmi/rv-command-registry';
import type { McpToolClass } from '../../plugins/mcp-bridge/rv-mcp-tool-class';
import type { TestCase } from './rv-test-case';
import { validateTestCaseCommands } from './rv-test-case-policy';
import { summarize, type TestRunReport, type TestCaseReport, type TestStepReport } from './rv-test-report';
import { testScopeOf, type TestScopeEndResult } from './rv-test-scope';
import { readSimTime } from './sim-wait-core';
import { executeStep, stepLabel } from './rv-test-runner-step';

/** Core-owned replay seam; no editor or job implementation is imported here. */
export interface MacroReplayReport { ok?: boolean; reason?: string; lines: Array<{ result?: string; status?: string; ok?: boolean }> }
export interface RunTestsOptions {
  viewer: RVViewer; cases: TestCase[]; plcTests?: boolean; seed?: number | null; resetBetween?: boolean;
  filter?: string; origin: CommandOrigin; signal?: AbortSignal; ceiling: McpToolClass; macroAllowed: boolean;
  registry?: CommandRegistry; now?: () => number; graceMs?: number; plcTimeoutSec?: number;
  replayMacro?: (name: string, o: { signal: AbortSignal }) => Promise<MacroReplayReport | 'no-editor'>;
}
export const RUNNER_END_GRACE_MS = 2000;
const active = new WeakSet<RVViewer>();
const generations = new WeakMap<RVViewer, number>();
const message = (e: unknown): string => e instanceof Error ? e.message : String(e);
function link(parent: AbortSignal, child: AbortController): () => void {
  const abort = () => child.abort(parent.reason);
  parent.addEventListener('abort', abort, { once: true });
  if (parent.aborted) abort();
  return () => parent.removeEventListener('abort', abort);
}
/** Drain cooperative work, but never hang the report on a broken command. */
async function bounded<T>(work: Promise<T>, signal: AbortSignal, graceMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort = () => {};
  const end = new Promise<never>((_, reject) => {
    abort = () => { timer = setTimeout(() => reject(new Error('step-did-not-end')), graceMs); };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([work, end]); }
  finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
}
/** Shared runtime validation for direct calls and command enablement. */
export function invalidRunArgs(args: unknown, requireCases = false): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'invalid-args: expected an object';
  const a = args as Record<string, unknown>;
  if ((requireCases || a.cases !== undefined) && !Array.isArray(a.cases)) return 'invalid-args: cases must be an array';
  if (a.filter !== undefined && typeof a.filter !== 'string') return 'invalid-args: filter must be a string';
  for (const key of ['plcTests', 'resetBetween']) {
    if (a[key] !== undefined && typeof a[key] !== 'boolean') return `invalid-args: ${key} must be a boolean`;
  }
  if (a.seed != null && (typeof a.seed !== 'number' || !Number.isFinite(a.seed))) return 'invalid-args: seed must be finite';
  return undefined;
}
export async function runTests(options: RunTestsOptions): Promise<TestRunReport> {
  const invalid = invalidRunArgs(options, true);
  if (invalid) throw new Error(invalid);
  const o = { ...options, registry: options.registry ?? commandRegistry };
  const viewer = o.viewer;
  if (active.has(viewer)) throw new Error('run-active: another test run is active');
  active.add(viewer);
  const offs: Array<() => void> = [];
  let offAbort = () => {};
  try {
    const generation = (generations.get(viewer) ?? 0) + 1;
    generations.set(viewer, generation);
    const run = new AbortController();
    offAbort = o.signal ? link(o.signal, run) : () => {};
    const documentId = viewer.documentOpenId;
    const modelRoot = viewer.currentModelRoot;
    const current = () => generations.get(viewer) === generation && !run.signal.aborted && viewer.documentOpenId === documentId && viewer.currentModelRoot === modelRoot;
    const invalidate = () => {
      generations.set(viewer, generation + 1);
      run.abort('model-changed');
    };
    const documentChanged = () => {
      if (viewer.documentOpenId !== documentId || viewer.currentModelRoot !== modelRoot) invalidate();
    };
    // The scope's independent clear listener may revert before dispatch drains.
    // We guarantee invalidated in-flight work and no subsequent case, not drain-before-revert on clear.
    offs.push(viewer.on('model-cleared', invalidate));
    offs.push(viewer.on('model-loaded', documentChanged));
    offs.push(viewer.on('document-opened', documentChanged));
    const dispatch = (id: string, args: unknown, signal: AbortSignal) => o.registry.execute(id, args,
      { viewer, origin: o.origin, signal, isCurrent: current });
    const now = o.now ?? Date.now;
    const report: TestRunReport = { startedAt: new Date(now()).toISOString(), simTimeStart: readSimTime(viewer), seed: o.seed ?? null, cases: [], totals: summarize([]) };
    const cases = o.cases.filter(c => !o.filter || c.name.includes(o.filter));
    try {
      for (let ci = 0; ci < cases.length; ci++) {
        documentChanged();
        const c = cases[ci];
        const start = now(), simStart = readSimTime(viewer);
        const entry: TestCaseReport = { name: c.name, source: c.document ?? c.name, kind: 'case', result: 'pass', durationMs: 0, simSeconds: 0, steps: [], leftovers: [] };
        report.cases.push(entry);
        const skip = (reason: string) => { entry.result = 'skipped'; entry.reason = reason; };
        if (!current()) { skip('run-ended'); continue; }
        const errors = await validateTestCaseCommands(o.resetBetween && cases.length > 1
          ? { ...c, steps: [...c.steps, { kind: 'do', do: 'sim.reset' }] } : c, o);
        if (errors.length) { entry.result = 'error'; entry.reason = `invalid: ${errors[0].code} step ${errors[0].stepIndex ?? 0}`; continue; }
        if (c.steps.some(s => s.kind === 'macro') && !o.replayMacro) { skip('macro needs the editor'); continue; }
        const controller = new AbortController();
        const unlink = link(run.signal, controller);
        let timedOut = false, token: string | undefined;
        const timer = setTimeout(() => { timedOut = true; controller.abort('case-timeout'); }, c.timeoutSec * 1000);
        try {
          const begin = await dispatch('test.scope.begin', { name: c.name }, controller.signal);
          if (!begin.ok) throw new Error(begin.reason);
          token = (begin.value as { token: string }).token;
          for (const [index, step] of c.steps.entries()) {
            const row: TestStepReport = { index, kind: step.kind, label: stepLabel(step), result: 'skipped', simTime: readSimTime(viewer) };
            entry.steps.push(row);
            if (entry.result !== 'pass') { row.message = 'previous step failed'; continue; }
            documentChanged();
            const stepController = new AbortController();
            const unstep = link(controller.signal, stepController);
            // The shared wait core owns its timeout so it can distinguish timeout from abort.
            const stepTimer = step.kind === 'wait' ? undefined : setTimeout(() => stepController.abort('timeout'), (step.timeoutSec ?? 20) * 1000);
            try {
              const work = controller.signal.aborted ? Promise.resolve<Partial<TestStepReport>>({ result: 'error', message: 'aborted' })
                : executeStep(o, step, token, stepController.signal, dispatch);
              Object.assign(row, await bounded(work, stepController.signal, o.graceMs ?? RUNNER_END_GRACE_MS));
              if (stepController.signal.aborted) { row.result = 'error'; row.message = 'aborted'; }
            } catch (error) {
              row.result = 'error'; row.message = message(error);
              if (row.message === 'step-did-not-end') {
                entry.reason = 'step-did-not-end';
                entry.leftovers.push(`late effect of ${stepLabel(step)}`);
                report.aborted = 'step-did-not-end';
                generations.set(viewer, generation + 1);
                run.abort('step-did-not-end');
              }
            } finally { clearTimeout(stepTimer); unstep(); }
            row.simTime = readSimTime(viewer);
            if (row.result !== 'pass') entry.result = row.result;
            if (row.result === 'skipped') entry.reason = row.message;
          }
        } catch (error) { entry.result = 'error'; entry.reason = message(error); }
        finally {
          clearTimeout(timer); unlink();
          if (token) {
            try {
              // Cleanup must remain dispatchable after abort/generation invalidation.
              const ended = await o.registry.execute('test.scope.end', { token }, { viewer, origin: o.origin });
              const scope = testScopeOf(viewer);
              let end = ended.ok ? ended.value as TestScopeEndResult : scope.lastEnd;
              if ((!ended.ok || !scope.lastEnd) && scope.isClosing) {
                // Model clear owns this rollback; retain the run guard until it drains or grace expires.
                let remaining = o.graceMs ?? RUNNER_END_GRACE_MS;
                while (scope.isClosing && remaining > 0) {
                  const interval = Math.min(10, remaining);
                  await new Promise<void>(resolve => setTimeout(resolve, interval));
                  remaining -= interval;
                }
                if (scope.isClosing) {
                  entry.result = 'error';
                  entry.leftovers.push('scope rollback still running');
                }
                end = scope.lastEnd;
              }
              if (!ended.ok && !end && !scope.isClosing) throw new Error(ended.reason);
              entry.leftovers.push(...(end?.leftovers ?? []).map(l => `${l.description}: ${l.reason}`));
            } catch (error) { entry.result = 'error'; entry.leftovers.push(`scope cleanup: ${message(error)}`); }
          }
          if (timedOut && entry.reason !== 'step-did-not-end') { entry.result = 'error'; entry.reason = 'case-timeout'; }
          entry.durationMs = now() - start; entry.simSeconds = Math.max(0, readSimTime(viewer) - simStart);
        }
        // Reset only BETWEEN executed cases, never after the final case.
        if (o.resetBetween && ci < cases.length - 1 && current() && token) {
          const reset = await dispatch('sim.reset', {}, run.signal);
          if (!reset.ok) { entry.result = 'error'; entry.reason = reset.reason; run.abort('reset-failed'); }
        }
      }
      if (o.plcTests && current()) {
        const controller = new AbortController();
        const unlink = link(run.signal, controller);
        const timer = setTimeout(() => controller.abort('timeout'), (o.plcTimeoutSec ?? 60) * 1000);
        let result;
        try {
          result = await bounded(dispatch('plc.testRun', { all: true }, controller.signal), controller.signal, o.graceMs ?? RUNNER_END_GRACE_MS);
          if (controller.signal.aborted) throw new Error(String(controller.signal.reason ?? 'aborted'));
        } catch (error) {
          const reason = message(error) === 'step-did-not-end' ? 'step-did-not-end'
            : controller.signal.aborted ? String(controller.signal.reason ?? 'aborted') : message(error);
          report.cases.push({ name: 'PLC tests', source: '', kind: 'plctest', result: 'error', reason,
            durationMs: 0, simSeconds: 0, steps: [], leftovers: [] });
          if (reason === 'step-did-not-end') {
            generations.set(viewer, generation + 1);
            run.abort(reason);
          }
          throw new Error(reason);
        } finally { clearTimeout(timer); unlink(); }
        if (!result.ok) {
          report.cases.push({ name: 'PLC tests', source: '', kind: 'plctest', result:
            result.kind === 'unavailable' || result.kind === 'commercial-feature' || result.reason.startsWith('unavailable') ? 'skipped' : 'error',
          reason: result.reason, durationMs: 0, simSeconds: 0, steps: [], leftovers: [] });
        } else {
          const tests = (result.value as { tests: Array<{ path: string; result: 'pass' | 'fail' | 'error'; message?: string; failId?: number; scans?: number; asserts?: number }> }).tests;
          for (const t of tests) if (!o.filter || t.path.includes(o.filter)) report.cases.push({
            name: t.path, source: t.path, kind: 'plctest', result: t.result, durationMs: 0, simSeconds: 0, leftovers: [],
            steps: [{ index: 0, kind: 'do', label: 'plc.testRun', result: t.result, message: t.message,
              actual: { failId: t.failId, scans: t.scans, asserts: t.asserts }, simTime: readSimTime(viewer) }],
          });
        }
      }
    } catch (error) {
      report.aborted = message(error);
      const last = report.cases.at(-1);
      if (last) { last.result = 'error'; last.reason = message(error); }
      for (const c of cases.slice(report.cases.length)) report.cases.push({
        name: c.name, source: c.document ?? c.name, kind: 'case', result: 'skipped', reason: 'run-ended',
        durationMs: 0, simSeconds: 0, steps: [], leftovers: [],
      });
    } finally { report.aborted ??= run.signal.aborted ? message(run.signal.reason) : undefined; report.totals = summarize(report.cases); }
    return report;
  } finally {
    active.delete(viewer);
    offAbort();
    for (const off of offs) off();
  }
}
