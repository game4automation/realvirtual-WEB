// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Type declarations for `dependency-audit.mjs` (plan-2574 Phase 3).
 *
 * Required because the Node test imports the module statically from TypeScript;
 * without it `npm run typecheck` fails with TS7016. Keep in step with the .mjs —
 * nothing ties the two together at compile time.
 */

/** Same contract as `spawnSync(..., { encoding: 'utf8' })`. */
export interface AuditRunResult {
  status: number | null;
  stdout?: string;
  stderr?: string;
  error?: Error;
}
export type AuditRunner = (command: string, args: string[], options: { cwd: string }) => AuditRunResult;

export interface AuditAdvisory {
  package: string;
  advisory: string;
  severity: string;
  title: string;
  url: string;
  range: string;
  nodes: string[];
}

export interface AuditException {
  package: string;
  advisory: string;
  reason: string;
  expires: string;
  approvedBy: string;
}

export interface InvalidAuditException {
  index: number;
  entry: unknown;
  problems: string[];
}

export interface DependencyAuditTargetResult {
  label: string;
  dir: string;
  ok: boolean;
  blockers: AuditAdvisory[];
  excepted: (AuditAdvisory & { exception: AuditException & { index: number } })[];
  nonBlocking: AuditAdvisory[];
}

export interface DependencyAuditOutcome {
  /** 0 = pass, 1 = blocker, 2 = technical failure. */
  exitCode: 0 | 1 | 2;
  results: DependencyAuditTargetResult[];
  errors: { label: string; error: string }[];
  invalidExceptions: InvalidAuditException[];
  unusedExceptions: (AuditException & { index: number })[];
}

export const BLOCKING_SEVERITIES: readonly string[];
export const EXCEPTION_APPROVERS: readonly string[];
export const MAX_EXCEPTION_DAYS: number;
export const EXCEPTIONS_SCHEMA_VERSION: number;
export const EXCEPTIONS_FILE: string;
export const DEFAULT_PRIVATE_SIBLING: string;

export function defaultRunner(command: string, args: string[], options: { cwd: string }): AuditRunResult;
export function todayIso(now?: Date): string;
export function runNpmAudit(dir: string, runner?: AuditRunner):
  { ok: true; report: Record<string, unknown> } | { ok: false; error: string };
export function collectAdvisories(report: unknown): AuditAdvisory[];
export function validateExceptions(document: unknown, today?: string): {
  valid: (AuditException & { index: number })[];
  invalid: InvalidAuditException[];
};
export function evaluateDependencyAudit(options: {
  targets: { label: string; dir: string }[];
  exceptions: unknown;
  runner?: AuditRunner;
  today?: string;
}): DependencyAuditOutcome;
export function formatDependencyAuditReport(outcome: DependencyAuditOutcome): string;
export function runDependencyAuditCli(argv: string[], deps?: {
  runner?: AuditRunner;
  today?: string;
  log?: (text: string) => void;
  coreRoot?: string;
}): number;
