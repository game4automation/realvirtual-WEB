// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export type TestResult = 'pass' | 'fail' | 'error' | 'skipped';
export interface TestStepReport {
  index: number; kind: 'do' | 'wait' | 'check' | 'macro'; label: string;
  result: TestResult; expected?: unknown; actual?: unknown; message?: string; simTime: number;
}
export interface TestCaseReport {
  name: string; source: string; kind: 'case' | 'plctest' | 'fuzz'; result: TestResult;
  reason?: string; durationMs: number; simSeconds: number; steps: TestStepReport[]; leftovers: string[];
}
export interface TestRunReport {
  startedAt: string; simTimeStart: number; seed: number | null; cases: TestCaseReport[];
  totals: Record<TestResult, number>; aborted?: string;
}
export function summarize(cases: readonly TestCaseReport[]): TestRunReport['totals'] {
  const totals = { pass: 0, fail: 0, error: 0, skipped: 0 };
  for (const entry of cases) totals[entry.result]++;
  return totals;
}
export function renderConsole(report: TestRunReport): string {
  const lines: string[] = [];
  for (const entry of report.cases) {
    lines.push(`${entry.result} ${entry.name}${entry.reason ? `: ${entry.reason}` : ''}`);
    for (const step of entry.steps) {
      if (step.result !== 'fail' && step.result !== 'error') continue;
      lines.push(`  ${step.index} ${step.label}: ${step.result}${step.message ? `: ${step.message}` : ''}`);
      if ('expected' in step) lines.push(`    expected: ${JSON.stringify(step.expected)}`);
      if ('actual' in step) lines.push(`    actual: ${JSON.stringify(step.actual)}`);
    }
    for (const leftover of entry.leftovers) lines.push(`  leftover: ${leftover}`);
  }
  return lines.join('\n');
}
