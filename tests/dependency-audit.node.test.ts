// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2574 Phase 3 — the release gate over `npm audit --omit=dev` (§9.1).
 *
 * Every case drives the gate through an injected process runner: the audit reports are inline
 * fixtures in the shape of `npm audit --json` (auditReportVersion 2), so the test needs neither
 * network nor node_modules. What is pinned here is the decision the release reads: exit 0 pass,
 * 1 blocker, 2 technical failure — and that a technical failure is never green.
 *
 * Runs under `npm run test:node` (`vitest.node.config.ts`).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  collectAdvisories,
  evaluateDependencyAudit,
  formatDependencyAuditReport,
  runDependencyAuditCli,
  validateExceptions,
  type AuditRunResult,
  type AuditRunner,
} from '../scripts/dependency-audit.mjs';

const TODAY = '2026-11-30';
const CORE = '/fixture/core';
const PRIV = '/fixture/private';
const TARGETS = [{ label: 'core', dir: CORE }, { label: 'private', dir: PRIV }];

const WS_ADVISORY = 'GHSA-58qx-3vcg-4xpx';
const WS_OTHER_ADVISORY = 'GHSA-3h5v-q93c-6h6q';

type Via = { source: number; name: string; title: string; url: string; severity: string; range: string };

function via(name: string, ghsa: string, severity: string, source = 1000): Via {
  return { source, name, title: `${name} advisory`, url: `https://github.com/advisories/${ghsa}`, severity, range: '<9.9.9' };
}

/** A minimal but structurally faithful `npm audit --json` report. */
function report(entries: Record<string, { severity: string; via: (Via | string)[] }> = {}) {
  const vulnerabilities = Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, {
    name, severity: entry.severity, isDirect: false, via: entry.via, effects: [], range: '*',
    nodes: [`node_modules/${name}`], fixAvailable: true,
  }]));
  const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 };
  for (const entry of Object.values(entries)) {
    counts[entry.severity as keyof typeof counts]++;
    counts.total++;
  }
  return { auditReportVersion: 2, vulnerabilities, metadata: { vulnerabilities: counts, dependencies: {} } };
}

const clean = () => report();
const wsHigh = () => report({
  mqtt: { severity: 'high', via: ['ws'] },
  ws: { severity: 'high', via: [via('ws', WS_ADVISORY, 'high')] },
});

/** `npm audit` exits with 1 as soon as it finds anything; with a clean tree with 0. */
function audited(body: unknown): AuditRunResult {
  const hasFindings = Object.keys((body as { vulnerabilities?: object }).vulnerabilities ?? {}).length > 0;
  return { status: hasFindings ? 1 : 0, stdout: JSON.stringify(body, null, 2), stderr: '' };
}

/** Runner that answers per working directory and records every call. */
function runnerFor(responses: Record<string, AuditRunResult | (() => AuditRunResult)>) {
  const calls: { command: string; args: string[]; cwd: string }[] = [];
  const runner: AuditRunner = (command, args, { cwd }) => {
    calls.push({ command, args, cwd });
    const response = responses[cwd];
    if (!response) throw new Error(`unexpected cwd ${cwd}`);
    return typeof response === 'function' ? response() : response;
  };
  return { runner, calls };
}

const exceptionsDoc = (exceptions: unknown[] = []) => ({ schemaVersion: 1, exceptions });
const wsException = (overrides: Record<string, unknown> = {}) => ({
  package: 'ws',
  advisory: WS_ADVISORY,
  reason: 'Node-only path, not in the browser bundle',
  expires: '2027-01-31',
  approvedBy: 'thomas',
  ...overrides,
});

function gate(core: AuditRunResult, priv: AuditRunResult, exceptions: unknown = exceptionsDoc()) {
  const { runner, calls } = runnerFor({ [CORE]: core, [PRIV]: priv });
  const outcome = evaluateDependencyAudit({ targets: TARGETS, exceptions, runner, today: TODAY });
  return { outcome, calls, text: formatDependencyAuditReport(outcome) };
}

describe('dependency-audit gate (plan-2574 §9.1)', () => {
  it('runs npm audit --omit=dev --json in core and private', () => {
    const { outcome, calls } = gate(audited(clean()), audited(clean()));
    expect(outcome.exitCode).toBe(0);
    expect(calls).toEqual([
      { command: 'npm', args: ['audit', '--omit=dev', '--json'], cwd: CORE },
      { command: 'npm', args: ['audit', '--omit=dev', '--json'], cwd: PRIV },
    ]);
  });

  it('blocks a high advisory without an exception (exit 1)', () => {
    const { outcome, text } = gate(audited(wsHigh()), audited(clean()));
    expect(outcome.exitCode).toBe(1);
    expect(outcome.results[0].blockers.map((a) => [a.package, a.advisory, a.severity]))
      .toEqual([['ws', WS_ADVISORY, 'high']]);
    expect(text).toContain(`BLOCKER  high     ws ${WS_ADVISORY}`);
    expect(text).toContain('Result: BLOCKED (exit 1)');
  });

  it('passes a high advisory covered by a valid exception for exactly that advisory (exit 0)', () => {
    const { outcome, text } = gate(audited(wsHigh()), audited(clean()), exceptionsDoc([wsException()]));
    expect(outcome.exitCode).toBe(0);
    expect(outcome.results[0].blockers).toEqual([]);
    expect(outcome.results[0].excepted.map((a) => a.advisory)).toEqual([WS_ADVISORY]);
    expect(outcome.unusedExceptions).toEqual([]);
    expect(text).toContain('EXCEPTED');
    expect(text).toContain('approved by thomas');
  });

  it('blocks when the exception has expired (exit 1)', () => {
    const { outcome } = gate(audited(wsHigh()), audited(clean()), exceptionsDoc([wsException({ expires: '2026-11-29' })]));
    expect(outcome.exitCode).toBe(1);
    expect(outcome.results[0].blockers).toHaveLength(1);
    expect(outcome.invalidExceptions[0].problems.join(' ')).toMatch(/expired on 2026-11-29/);
  });

  it('an exception that expires today still applies', () => {
    const { outcome } = gate(audited(wsHigh()), audited(clean()), exceptionsDoc([wsException({ expires: TODAY })]));
    expect(outcome.exitCode).toBe(0);
  });

  it('an exception for another advisory of the same package does not apply (exit 1)', () => {
    const { outcome } = gate(audited(wsHigh()), audited(clean()), exceptionsDoc([wsException({ advisory: WS_OTHER_ADVISORY })]));
    expect(outcome.exitCode).toBe(1);
    expect(outcome.results[0].blockers.map((a) => a.advisory)).toEqual([WS_ADVISORY]);
    expect(outcome.unusedExceptions.map((e) => e.advisory)).toEqual([WS_OTHER_ADVISORY]);
  });

  it('an exception for the same advisory id on another package does not apply (exit 1)', () => {
    const { outcome } = gate(audited(wsHigh()), audited(clean()), exceptionsDoc([wsException({ package: 'mqtt' })]));
    expect(outcome.exitCode).toBe(1);
  });

  it('moderate and low findings only pass and are listed (exit 0)', () => {
    const body = report({
      dompurify: { severity: 'moderate', via: [via('dompurify', 'GHSA-v2wj-7wpq-c8vv', 'moderate', 1), via('dompurify', 'GHSA-6688-9rhm-gjv2', 'low', 2)] },
      'monaco-editor': { severity: 'moderate', via: ['dompurify'] },
    });
    const { outcome, text } = gate(audited(body), audited(clean()));
    expect(outcome.exitCode).toBe(0);
    expect(outcome.results[0].nonBlocking.map((a) => `${a.severity}:${a.advisory}`))
      .toEqual(['low:GHSA-6688-9rhm-gjv2', 'moderate:GHSA-v2wj-7wpq-c8vv']);
    expect(text).toContain('info     moderate dompurify GHSA-v2wj-7wpq-c8vv');
    expect(text).toContain('Result: PASS (exit 0)');
  });

  it('blocks a critical advisory without an exception (exit 1)', () => {
    const body = report({ handlebars: { severity: 'critical', via: [via('handlebars', 'GHSA-2cf5-4w76-r9qv', 'critical')] } });
    const { outcome } = gate(audited(clean()), audited(body));
    expect(outcome.exitCode).toBe(1);
    expect(outcome.results[1].blockers.map((a) => a.severity)).toEqual(['critical']);
  });

  it('judges each advisory by its own severity, not by the package maximum', () => {
    const body = report({
      ws: { severity: 'high', via: [via('ws', WS_ADVISORY, 'high', 1), via('ws', WS_OTHER_ADVISORY, 'moderate', 2)] },
    });
    const { outcome } = gate(audited(body), audited(clean()), exceptionsDoc([wsException()]));
    expect(outcome.exitCode).toBe(0);
    expect(outcome.results[0].nonBlocking.map((a) => a.advisory)).toEqual([WS_OTHER_ADVISORY]);
  });

  describe('invalid exceptions are not applied and block', () => {
    const cases: [string, Record<string, unknown>, RegExp][] = [
      ['unknown approvedBy', { approvedBy: 'mallory' }, /approvedBy/],
      ['missing approvedBy', { approvedBy: undefined }, /approvedBy/],
      ['missing expires', { expires: undefined }, /`expires` missing/],
      ['malformed expires', { expires: '31.01.2027' }, /not a valid YYYY-MM-DD/],
      ['impossible calendar date', { expires: '2027-02-31' }, /not a valid YYYY-MM-DD/],
      ['expires more than 90 days ahead', { expires: '2027-03-01' }, /more than 90 days ahead/],
      ['missing reason', { reason: '' }, /`reason` missing/],
    ];
    for (const [name, overrides, problem] of cases) {
      it(name, () => {
        const entry = wsException(overrides);
        for (const key of Object.keys(overrides)) if (overrides[key] === undefined) delete (entry as Record<string, unknown>)[key];
        const { outcome, text } = gate(audited(wsHigh()), audited(clean()), exceptionsDoc([entry]));
        expect(outcome.exitCode).toBe(1);
        expect(outcome.results[0].blockers).toHaveLength(1);
        expect(outcome.invalidExceptions).toHaveLength(1);
        expect(outcome.invalidExceptions[0].problems.join(' ')).toMatch(problem);
        expect(text).toContain('Invalid exceptions');
      });
    }

    it('exactly 90 days ahead is still valid', () => {
      const { outcome } = gate(audited(wsHigh()), audited(clean()), exceptionsDoc([wsException({ expires: '2027-02-28' })]));
      expect(outcome.exitCode).toBe(0);
    });

    it('an invalid entry blocks even without a matching advisory', () => {
      const { outcome } = gate(audited(clean()), audited(clean()), exceptionsDoc([wsException({ approvedBy: 'nobody' })]));
      expect(outcome.exitCode).toBe(1);
    });
  });

  describe('core and private are both required', () => {
    it('core green + private red -> exit 1', () => {
      const { outcome } = gate(audited(clean()), audited(wsHigh()));
      expect(outcome.exitCode).toBe(1);
      expect(outcome.results.map((r) => r.blockers.length)).toEqual([0, 1]);
    });

    it('core red + private green -> exit 1', () => {
      const { outcome } = gate(audited(wsHigh()), audited(clean()));
      expect(outcome.exitCode).toBe(1);
      expect(outcome.results.map((r) => r.blockers.length)).toEqual([1, 0]);
    });
  });

  describe('technical failures are never green (exit 2)', () => {
    it('npm audit exiting with status 1 but valid JSON is evaluated, not a failure', () => {
      const { outcome } = gate({ status: 1, stdout: JSON.stringify(clean()), stderr: '' }, audited(clean()));
      expect(outcome.errors).toEqual([]);
      expect(outcome.exitCode).toBe(0);
    });

    it('broken audit JSON -> exit 2', () => {
      const { outcome, text } = gate({ status: 1, stdout: '{"auditReportVersion": 2, "vulnerab', stderr: '' }, audited(clean()));
      expect(outcome.exitCode).toBe(2);
      expect(outcome.errors[0]).toMatchObject({ label: 'core' });
      expect(outcome.errors[0].error).toMatch(/broken JSON/);
      expect(text).toContain('Result: ERROR (exit 2)');
    });

    it('the audit call cannot be started -> exit 2', () => {
      const { outcome } = gate({ status: null, error: new Error('spawn npm ENOENT') }, audited(clean()));
      expect(outcome.exitCode).toBe(2);
      expect(outcome.errors[0].error).toMatch(/could not be started/);
    });

    it('the runner throws -> exit 2', () => {
      const { runner } = runnerFor({ [CORE]: () => { throw new Error('boom'); }, [PRIV]: audited(clean()) });
      const outcome = evaluateDependencyAudit({ targets: TARGETS, exceptions: exceptionsDoc(), runner, today: TODAY });
      expect(outcome.exitCode).toBe(2);
    });

    it('a single failing call (private) fails the gate even when core is clean', () => {
      const { outcome } = gate(audited(clean()), { status: 1, stdout: '', stderr: 'npm error code ENOLOCK' });
      expect(outcome.exitCode).toBe(2);
      expect(outcome.errors).toEqual([{ label: 'private', error: expect.stringMatching(/no report.*ENOLOCK/) }]);
      expect(outcome.results[0].ok).toBe(true);
      expect(outcome.results[1].ok).toBe(false);
    });

    it('a registry error reported as JSON (offline) -> exit 2', () => {
      const offline = { error: { code: 'ENOTFOUND', summary: 'request to https://registry.npmjs.org failed', detail: '' } };
      const { outcome } = gate({ status: 1, stdout: JSON.stringify(offline), stderr: '' }, audited(clean()));
      expect(outcome.exitCode).toBe(2);
      expect(outcome.errors[0].error).toMatch(/registry\.npmjs\.org failed/);
    });

    it('an unexpected exit status -> exit 2', () => {
      const { outcome } = gate({ status: 137, stdout: '', stderr: 'Killed' }, audited(clean()));
      expect(outcome.exitCode).toBe(2);
    });

    it('a technical failure outranks a blocker', () => {
      const { outcome } = gate(audited(wsHigh()), { status: 1, stdout: 'not json', stderr: '' });
      expect(outcome.exitCode).toBe(2);
      expect(outcome.results[0].blockers).toHaveLength(1);
    });

    it('a structurally broken exceptions document -> exit 2', () => {
      const { outcome } = gate(audited(clean()), audited(clean()), { schemaVersion: 2, exceptions: [] });
      expect(outcome.exitCode).toBe(2);
      expect(outcome.errors[0].label).toBe('exceptions');
    });
  });

  it('collectAdvisories de-duplicates and ignores string via entries', () => {
    const advisories = collectAdvisories(wsHigh());
    expect(advisories.map((a) => `${a.package}:${a.advisory}`)).toEqual([`ws:${WS_ADVISORY}`]);
  });

  it('validateExceptions accepts the empty shipped list', () => {
    expect(validateExceptions(exceptionsDoc(), TODAY)).toEqual({ valid: [], invalid: [] });
  });
});

describe('dependency-audit CLI', () => {
  const temporary: string[] = [];
  afterEach(() => temporary.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));

  function layout(exceptions: unknown = exceptionsDoc()) {
    const root = mkdtempSync(join(tmpdir(), 'rv-dependency-audit-'));
    temporary.push(root);
    const core = join(root, 'core');
    const priv = join(root, 'priv');
    mkdirSync(core, { recursive: true });
    mkdirSync(priv, { recursive: true });
    writeFileSync(join(core, 'package.json'), '{"name":"core"}');
    writeFileSync(join(priv, 'package.json'), '{"name":"priv"}');
    writeFileSync(join(core, 'dependency-audit-exceptions.json'), typeof exceptions === 'string' ? exceptions : JSON.stringify(exceptions));
    return { core, priv };
  }

  it('audits core and the given private package and returns the gate exit code', () => {
    const { core, priv } = layout();
    const { runner, calls } = runnerFor({ [core]: audited(clean()), [priv]: audited(wsHigh()) });
    const output: string[] = [];
    const code = runDependencyAuditCli(['--core', core, '--private', priv], { runner, today: TODAY, log: (t) => output.push(t) });
    expect(code).toBe(1);
    expect(calls.map((c) => c.cwd)).toEqual([core, priv]);
    expect(output.join('\n')).toContain('BLOCKER');
  });

  it('a missing private package is a technical failure (exit 2), never a core-only pass', () => {
    const { core } = layout();
    const { runner, calls } = runnerFor({});
    const output: string[] = [];
    const code = runDependencyAuditCli(['--core', core, '--private', join(core, 'does-not-exist')], { runner, today: TODAY, log: (t) => output.push(t) });
    expect(code).toBe(2);
    expect(calls).toEqual([]);
    expect(output.join('\n')).toMatch(/private package not found/);
  });

  it('an unreadable exceptions file -> exit 2', () => {
    const { core, priv } = layout('{ not json');
    const { runner } = runnerFor({ [core]: audited(clean()), [priv]: audited(clean()) });
    const code = runDependencyAuditCli(['--core', core, '--private', priv], { runner, today: TODAY, log: () => {} });
    expect(code).toBe(2);
  });

  it('an unknown argument -> exit 2', () => {
    expect(runDependencyAuditCli(['--frobnicate'], { log: () => {} })).toBe(2);
  });
});
