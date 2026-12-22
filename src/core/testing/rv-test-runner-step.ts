// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ExecuteResult } from '../hmi/rv-command-registry';
import type { TestStep } from './rv-test-case';
import type { TestStepReport } from './rv-test-report';
import type { RunTestsOptions } from './rv-test-runner';
import { coerceValue, conditionHolds, readSimTime, waitForSignal } from './sim-wait-core';
import { waitSimSeconds } from './sim-wait-time-command';

export function stepLabel(step: TestStep): string {
  return step.note ?? (step.kind === 'do' ? step.do : step.kind === 'macro' ? step.macro
    : JSON.stringify(step.kind === 'wait' ? step.wait : step.check));
}
export function commandAnswer(result: ExecuteResult): Partial<TestStepReport> {
  if (result.ok) return { result: 'pass', actual: result.value };
  return { result: ['disabled', 'unavailable', 'commercial-feature'].includes(result.kind) ? 'fail' : 'error', message: result.reason };
}
function subset(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== 'object') return actual === expected;
  if (actual === null || typeof actual !== 'object') return false;
  if (Array.isArray(expected) && !Array.isArray(actual)) return false;
  return Object.entries(expected).every(([key, value]) => Object.hasOwn(actual, key)
    && subset((actual as Record<string, unknown>)[key], value));
}
export async function executeStep(
  o: RunTestsOptions, step: TestStep, token: string, signal: AbortSignal,
  dispatch: (id: string, args: unknown, signal: AbortSignal) => Promise<ExecuteResult>,
): Promise<Partial<TestStepReport>> {
  if (step.kind === 'do') {
    const args = { ...step.args };
    if (Object.hasOwn(o.registry!.get(step.do)?.argsSchema ?? {}, 'scope')) args.scope = token;
    return commandAnswer(await dispatch(step.do, args, signal));
  }
  if (step.kind === 'macro') {
    const actual = await o.replayMacro!(step.macro, { signal });
    if (actual === 'no-editor') return { result: 'skipped', message: 'macro needs the editor' };
    if (actual.ok === false || (actual.reason && !['ok', 'pass', 'done', 'completed'].includes(actual.reason))) {
      return { actual, result: 'fail', message: actual.reason ?? 'macro replay failed' };
    }
    return { actual, result: actual.lines.some(line => line.result === 'fail' || line.result === 'error'
      || (line.status !== undefined && !['ok', 'pass', 'noop', 'skipped'].includes(line.status)) || line.ok === false) ? 'fail' : 'pass' };
  }
  if (step.kind === 'wait') {
    const args = { ...step.wait, timeoutSec: step.timeoutSec ?? 20 };
    const answer = 'signal' in args ? await waitForSignal(o.viewer, args, { signal })
      : await waitSimSeconds(o.viewer, args, { signal });
    return { result: answer.met ? 'pass' : answer.reason === 'aborted' ? 'error' : 'fail', expected: step.wait,
      actual: 'value' in answer ? answer.value : answer.waitedSimSeconds,
      ...(answer.met ? {} : { message: answer.reason === 'timeout' && o.viewer.isSimulationPaused
        ? 'timeout (simulation paused)' : answer.reason }), simTime: readSimTime(o.viewer) };
  }
  const check = step.check;
  if ('signal' in check) {
    const actual = o.viewer.signalStore?.get(check.signal);
    if (actual === undefined) return { result: 'fail', message: 'signal-missing', expected: check.value };
    return { result: conditionHolds(actual, check.op ?? '==', coerceValue(check.value)!) ? 'pass' : 'fail', expected: check.value, actual };
  }
  const answer = await dispatch(check.query, check.args ?? {}, signal);
  if (!answer.ok) return commandAnswer(answer);
  let actual = answer.value;
  if (check.path) for (const key of check.path.split('.')) {
    actual = actual !== null && typeof actual === 'object' && Object.hasOwn(actual, key)
      ? (actual as Record<string, unknown>)[key] : undefined;
  }
  const expected = check.expect ?? check.value;
  const op = check.op ?? '==';
  const pass = check.expect !== undefined ? subset(actual, check.expect)
    : op === '==' ? actual === expected : op === '!=' ? actual !== expected
      : typeof actual === 'number' && typeof expected === 'number'
        && (op === '>' ? actual > expected : op === '>=' ? actual >= expected : op === '<' ? actual < expected : actual <= expected);
  return { result: pass ? 'pass' : 'fail', expected, actual };
}
