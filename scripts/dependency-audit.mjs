// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * dependency-audit.mjs — release gate for the runtime dependencies (plan-2574 Phase 3).
 *
 * Runs `npm audit --omit=dev --json` in the core package and in the private package and
 * blocks on every `high` or `critical` advisory that is not covered by a valid entry in
 * `dependency-audit-exceptions.json`. "Runtime" means everything except devDependencies:
 * exactly what a customer's scanner sees after `npm ci` in a delivered workspace.
 *
 * Exceptions apply to ONE advisory of ONE package, never to a whole package. An entry is
 * valid only with a known approver (`approvedBy`), a reason and an `expires` date that is
 * not in the past and at most 90 days ahead. An invalid entry is itself a blocker: the list
 * must stay clean, so an expired entry is removed or renewed deliberately, not ignored.
 *
 * Exit codes:
 *   0  no blocking advisory (moderate/low findings are listed, they do not block)
 *   1  blocker: high/critical advisory without a valid exception, or an invalid exception
 *   2  technical failure: an audit call failed, returned no or broken JSON, the private
 *      package was not found, or the exceptions file is unreadable. Never treated as green.
 *
 * `npm audit` itself exits with status 1 whenever it finds anything; that is a normal,
 * evaluated result as long as stdout carries a valid report.
 *
 * Usage:
 *   node scripts/dependency-audit.mjs
 *   node scripts/dependency-audit.mjs --private <dir>      # private package (default: sibling)
 *   node scripts/dependency-audit.mjs --core <dir> --exceptions <file>
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const BLOCKING_SEVERITIES = Object.freeze(['high', 'critical']);
export const EXCEPTION_APPROVERS = Object.freeze(['thomas', 'vincent']);
export const MAX_EXCEPTION_DAYS = 90;
export const EXCEPTIONS_SCHEMA_VERSION = 1;
export const EXCEPTIONS_FILE = 'dependency-audit-exceptions.json';
/** The private package next to the core, as the development checkout lays it out. */
export const DEFAULT_PRIVATE_SIBLING = '../realvirtual-WebViewer-Private~';

const AUDIT_ARGS = Object.freeze(['audit', '--omit=dev', '--json']);
const DAY_MS = 24 * 60 * 60 * 1000;

function quoteNpmArg(argument) {
  return /[\s"^&|<>()%!]/.test(argument) ? `"${argument.replace(/"/g, '""')}"` : argument;
}

/**
 * The real process runner. Same contract as `spawnSync(..., { encoding: 'utf8' })`:
 * returns `{ status, stdout, stderr, error }`. Tests inject their own runner instead.
 */
export function defaultRunner(command, args, { cwd }) {
  const options = { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 };
  if (process.platform !== 'win32') return spawnSync(command, args, options);
  // Node refuses to spawn .cmd without a shell (CVE-2024-27980): build a quoted command line.
  return spawnSync([`${command}.cmd`, ...args.map(quoteNpmArg)].join(' '), { ...options, shell: true });
}

/** Today as `YYYY-MM-DD` (local calendar day — the day the release runs). */
export function todayIso(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function parseIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00Z`);
  if (Number.isNaN(time)) return null;
  // Rejects 2027-02-31 and friends: Date.parse rolls them over silently.
  return new Date(time).toISOString().slice(0, 10) === value ? time : null;
}

function firstLine(text) {
  return String(text ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
}

/**
 * Runs one `npm audit --omit=dev --json` and returns the parsed report, or a technical error.
 * @returns {{ ok: true, report: object } | { ok: false, error: string }}
 */
export function runNpmAudit(dir, runner = defaultRunner) {
  let result;
  try {
    result = runner('npm', [...AUDIT_ARGS], { cwd: dir });
  } catch (error) {
    return { ok: false, error: `npm audit could not be started: ${error?.message ?? error}` };
  }
  if (!result || result.error) {
    return { ok: false, error: `npm audit could not be started: ${result?.error?.message ?? 'no result'}` };
  }
  if (result.status !== 0 && result.status !== 1) {
    return { ok: false, error: `npm audit exited with status ${result.status}: ${firstLine(result.stderr) || firstLine(result.stdout) || 'no output'}` };
  }
  const stdout = String(result.stdout ?? '').trim();
  if (!stdout) {
    return { ok: false, error: `npm audit returned no report (status ${result.status}): ${firstLine(result.stderr) || 'empty output'}` };
  }
  let report;
  try {
    report = JSON.parse(stdout);
  } catch (error) {
    return { ok: false, error: `npm audit returned broken JSON: ${error.message}` };
  }
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return { ok: false, error: 'npm audit returned JSON that is not a report object.' };
  }
  // Registry down, no lockfile, offline: npm still prints JSON, but as `{ "error": { ... } }`.
  if (report.error) {
    const summary = report.error.summary ?? report.error.message ?? report.error.code ?? JSON.stringify(report.error);
    return { ok: false, error: `npm audit failed: ${firstLine(summary)}` };
  }
  if (!report.vulnerabilities || typeof report.vulnerabilities !== 'object' || !report.metadata) {
    return { ok: false, error: 'npm audit report has no `vulnerabilities`/`metadata` section (unexpected format).' };
  }
  return { ok: true, report };
}

function advisoryId(via) {
  const match = /GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}/i.exec(String(via.url ?? ''));
  return match ? match[0] : String(via.source ?? via.url ?? 'unknown');
}

/**
 * Flattens an npm audit report into one entry per (package, advisory). Only the `via` objects
 * carry advisories; string `via` entries ("depends on a vulnerable X") point at the package that
 * carries the advisory itself and add nothing new.
 */
export function collectAdvisories(report) {
  const found = new Map();
  for (const [key, vulnerability] of Object.entries(report?.vulnerabilities ?? {})) {
    for (const via of vulnerability?.via ?? []) {
      if (!via || typeof via !== 'object') continue;
      const pkg = String(via.name ?? vulnerability.name ?? key);
      const advisory = advisoryId(via);
      const id = `${pkg}\0${advisory.toUpperCase()}`;
      if (found.has(id)) continue;
      found.set(id, {
        package: pkg,
        advisory,
        severity: String(via.severity ?? vulnerability.severity ?? 'unknown').toLowerCase(),
        title: String(via.title ?? ''),
        url: String(via.url ?? ''),
        range: String(via.range ?? ''),
        nodes: [...(report.vulnerabilities[pkg]?.nodes ?? vulnerability.nodes ?? [])],
      });
    }
  }
  return [...found.values()].sort((a, b) => a.package.localeCompare(b.package) || a.advisory.localeCompare(b.advisory));
}

/**
 * Parses and validates the exceptions document. A structurally broken document (wrong schema
 * version, `exceptions` not an array) throws: that is a technical failure, exit 2. A single
 * bad entry does not throw; it lands in `invalid` with its problems.
 */
export function validateExceptions(document, today = todayIso()) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error('Exceptions file is not a JSON object.');
  }
  if (document.schemaVersion !== EXCEPTIONS_SCHEMA_VERSION) {
    throw new Error(`Exceptions file has schemaVersion ${JSON.stringify(document.schemaVersion)}, expected ${EXCEPTIONS_SCHEMA_VERSION}.`);
  }
  if (!Array.isArray(document.exceptions)) throw new Error('Exceptions file has no `exceptions` array.');
  const todayTime = parseIsoDate(today);
  if (todayTime === null) throw new Error(`Invalid reference date: ${today}`);
  const latest = todayTime + MAX_EXCEPTION_DAYS * DAY_MS;
  const valid = [];
  const invalid = [];
  document.exceptions.forEach((entry, index) => {
    const problems = [];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      invalid.push({ index, entry, problems: ['entry is not an object'] });
      return;
    }
    if (typeof entry.package !== 'string' || !entry.package.trim()) problems.push('`package` missing');
    if (typeof entry.advisory !== 'string' || !entry.advisory.trim()) problems.push('`advisory` missing');
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) problems.push('`reason` missing');
    if (!EXCEPTION_APPROVERS.includes(entry.approvedBy)) {
      problems.push(`\`approvedBy\` must be one of ${EXCEPTION_APPROVERS.join(', ')} (got ${JSON.stringify(entry.approvedBy)})`);
    }
    if (entry.expires === undefined) {
      problems.push('`expires` missing');
    } else {
      const expires = parseIsoDate(entry.expires);
      if (expires === null) problems.push(`\`expires\` is not a valid YYYY-MM-DD date (${JSON.stringify(entry.expires)})`);
      else if (expires < todayTime) problems.push(`expired on ${entry.expires}`);
      else if (expires > latest) problems.push(`\`expires\` ${entry.expires} is more than ${MAX_EXCEPTION_DAYS} days ahead`);
    }
    if (problems.length) invalid.push({ index, entry, problems });
    else valid.push({ ...entry, index });
  });
  return { valid, invalid };
}

function matchesException(advisory, exception) {
  return exception.package === advisory.package
    && exception.advisory.trim().toUpperCase() === advisory.advisory.toUpperCase();
}

/**
 * The gate. `targets` is the list of packages to audit (`[{ label, dir }]`), `exceptions` the
 * parsed exceptions document. Pure apart from the injected runner.
 */
export function evaluateDependencyAudit({ targets, exceptions, runner = defaultRunner, today = todayIso() }) {
  const errors = [];
  let checked;
  try {
    checked = validateExceptions(exceptions, today);
  } catch (error) {
    errors.push({ label: 'exceptions', error: error.message });
    checked = { valid: [], invalid: [] };
  }
  const used = new Set();
  const results = [];
  for (const target of targets) {
    const audit = runNpmAudit(target.dir, runner);
    if (!audit.ok) {
      errors.push({ label: target.label, error: audit.error });
      results.push({ label: target.label, dir: target.dir, ok: false, blockers: [], excepted: [], nonBlocking: [] });
      continue;
    }
    const blockers = [];
    const excepted = [];
    const nonBlocking = [];
    for (const advisory of collectAdvisories(audit.report)) {
      if (!BLOCKING_SEVERITIES.includes(advisory.severity)) {
        nonBlocking.push(advisory);
        continue;
      }
      const exception = checked.valid.find((entry) => matchesException(advisory, entry));
      if (exception) {
        used.add(exception.index);
        excepted.push({ ...advisory, exception });
      } else {
        blockers.push(advisory);
      }
    }
    results.push({ label: target.label, dir: target.dir, ok: true, blockers, excepted, nonBlocking });
  }
  const blockerCount = results.reduce((sum, result) => sum + result.blockers.length, 0) + checked.invalid.length;
  const exitCode = errors.length ? 2 : blockerCount ? 1 : 0;
  return {
    exitCode,
    results,
    errors,
    invalidExceptions: checked.invalid,
    unusedExceptions: checked.valid.filter((entry) => !used.has(entry.index)),
  };
}

/** Human-readable report of {@link evaluateDependencyAudit}. */
export function formatDependencyAuditReport(outcome) {
  const lines = ['Dependency audit (npm audit --omit=dev; blocking: high, critical)'];
  const describe = (advisory) => `${advisory.severity.padEnd(8)} ${advisory.package} ${advisory.advisory}`
    + (advisory.title ? ` - ${advisory.title}` : '');
  for (const result of outcome.results) {
    lines.push('', `[${result.label}] ${result.dir}`);
    if (!result.ok) {
      lines.push('  NOT CHECKED (technical failure, see below)');
      continue;
    }
    if (!result.blockers.length && !result.excepted.length && !result.nonBlocking.length) lines.push('  no advisories');
    for (const advisory of result.blockers) lines.push(`  BLOCKER  ${describe(advisory)}`);
    for (const advisory of result.excepted) {
      lines.push(`  EXCEPTED ${describe(advisory)} (until ${advisory.exception.expires}, approved by ${advisory.exception.approvedBy})`);
    }
    for (const advisory of result.nonBlocking) lines.push(`  info     ${describe(advisory)}`);
  }
  if (outcome.invalidExceptions.length) {
    lines.push('', 'Invalid exceptions (blocking - fix or remove the entry):');
    for (const invalid of outcome.invalidExceptions) {
      const name = invalid.entry && typeof invalid.entry === 'object'
        ? `${invalid.entry.package ?? '?'} ${invalid.entry.advisory ?? '?'}` : `#${invalid.index}`;
      lines.push(`  ${name}: ${invalid.problems.join('; ')}`);
    }
  }
  if (outcome.unusedExceptions.length) {
    lines.push('', 'Unused exceptions (no matching high/critical advisory - consider removing):');
    for (const entry of outcome.unusedExceptions) lines.push(`  ${entry.package} ${entry.advisory} (until ${entry.expires})`);
  }
  if (outcome.errors.length) {
    lines.push('', 'Technical failures (the gate cannot pass without a complete audit):');
    for (const failure of outcome.errors) lines.push(`  [${failure.label}] ${failure.error}`);
  }
  const verdict = outcome.exitCode === 0 ? 'PASS' : outcome.exitCode === 1 ? 'BLOCKED' : 'ERROR';
  lines.push('', `Result: ${verdict} (exit ${outcome.exitCode})`);
  return lines.join('\n');
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined || next.startsWith('--')) throw new Error(`${argument} needs a value.`);
      return next;
    };
    if (argument === '--core') options.core = value();
    else if (argument === '--private') options.private = value();
    else if (argument === '--exceptions') options.exceptions = value();
    else if (argument === '--help' || argument === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  return options;
}

/**
 * CLI entry, injectable for tests. Returns the exit code; never calls `process.exit`.
 * @param {string[]} argv
 * @param {{ runner?: Function, today?: string, log?: (text: string) => void, coreRoot?: string }} deps
 */
export function runDependencyAuditCli(argv, deps = {}) {
  const log = deps.log ?? ((text) => console.log(text));
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    log(`dependency-audit: ${error.message}`);
    return 2;
  }
  if (options.help) {
    log('Usage: node scripts/dependency-audit.mjs [--core <dir>] [--private <dir>] [--exceptions <file>]');
    return 0;
  }
  const coreDir = resolve(options.core ?? deps.coreRoot ?? SCRIPT_ROOT);
  // An explicit --private is relative to the caller's cwd; the default is the core's sibling.
  const privateDir = options.private ? resolve(options.private) : resolve(coreDir, DEFAULT_PRIVATE_SIBLING);
  if (!existsSync(join(privateDir, 'package.json'))) {
    log(`dependency-audit: private package not found at ${privateDir} (pass --private <dir>). `
      + 'The gate covers core AND private; it does not pass with one of them missing.');
    return 2;
  }
  const exceptionsPath = resolve(options.exceptions ?? join(coreDir, EXCEPTIONS_FILE));
  let exceptions;
  try {
    exceptions = JSON.parse(readFileSync(exceptionsPath, 'utf8'));
  } catch (error) {
    log(`dependency-audit: cannot read exceptions file ${exceptionsPath}: ${error.message}`);
    return 2;
  }
  const outcome = evaluateDependencyAudit({
    targets: [{ label: 'core', dir: coreDir }, { label: 'private', dir: privateDir }],
    exceptions,
    runner: deps.runner ?? defaultRunner,
    today: deps.today ?? todayIso(),
  });
  log(formatDependencyAuditReport(outcome));
  return outcome.exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runDependencyAuditCli(process.argv.slice(2));
}
