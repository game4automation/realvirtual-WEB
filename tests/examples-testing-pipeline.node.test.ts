// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { loadTestCase } from '../src/core/testing/rv-test-case';

// Reuse cosmiconfig's existing locked YAML dependency; no new dependency.
const require = createRequire(import.meta.url);
const yaml = createRequire(require.resolve('cosmiconfig/package.json'))('yaml') as {
  parse(text: string): any;
};
const read = (file: string): string => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const entry = 'examples/testing/run-tests.ps1';

describe('commissioning pipeline examples', () => {
  it('parses GitHub YAML and invokes the shared script exactly once', () => {
    const source = read('examples/testing/github-actions.yml');
    const pipeline = yaml.parse(source);
    expect(pipeline.jobs.commissioning['runs-on']).toContain('Windows');
    const steps = pipeline.jobs.commissioning.steps;
    const commands = steps.filter((step: any) => typeof step.run === 'string');
    expect(commands).toHaveLength(1);
    expect(commands[0].run).toMatch(/^\.\/examples\/testing\/run-tests\.ps1\s/);
    expect(commands[0].run).toContain('-Document doc_demorealvirtualweb_7l7hfw');
    expect(source.split(entry)).toHaveLength(2);
    expect(commands[0].env.CONNECT_EXE).toBe('${{ vars.CONNECT_EXE }}');
    const artifact = steps.find((step: any) => step.uses?.startsWith('actions/upload-artifact@'));
    expect(artifact.if).toBe('always()');
    expect(artifact.with.path).toBe('out/junit.xml');
  });

  it('parses GitLab YAML and invokes the shared script exactly once', () => {
    const source = read('examples/testing/gitlab-ci.yml');
    const job = yaml.parse(source).commissioning;
    expect(job.tags).toContain('windows');
    expect(job.script).toHaveLength(1);
    expect(job.script[0]).toMatch(/^powershell\.exe -NoProfile -File examples\/testing\/run-tests\.ps1\s/);
    expect(source.split(entry)).toHaveLength(2);
    expect(job.script[0]).toContain('$env:CONNECT_EXE');
    expect(job.script[0]).toContain('-Document doc_demorealvirtualweb_7l7hfw');
    expect(job.artifacts.when).toBe('always');
    expect(job.artifacts.reports.junit).toBe('out/junit.xml');
    expect(job.artifacts.paths).toContain('out/junit.xml');
  });

  it('loads the shipped smoke case with the strict loader', () => {
    const loaded = loadTestCase(read('public/demo-realvirtual/tests/smoke.test.json'));
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) throw new Error(JSON.stringify(loaded.errors));
    expect(loaded.testCase.steps).toEqual([
      { kind: 'wait', wait: { simSeconds: 0.1 }, timeoutSec: 10 },
    ]);
  });

  it('keeps the runner ASCII and stops the service inside finally', () => {
    const script = read(entry);
    expect(script).toMatch(/^[\x00-\x7f]*$/);
    expect(script).toMatch(/finally\s*\{\s*try\s*\{\s*\$stopCode = Invoke-Connect @\('--headless-stop', '--port'/);
    // The executable is a Windows GUI program: the call operator returned at once with exit 0 in a
    // real run. Start-Process -Wait is wrong too: it waits for the detached gateway a cold start
    // leaves running, so the script waits for the started process alone.
    expect(script).toMatch(/Start-Process -FilePath \$ConnectExe [^\n]*-PassThru/);
    expect(script).not.toMatch(/^\s*\$process = Start-Process[^\n]*-Wait\b/m);
    expect(script).toContain('$process.WaitForExit()');
    expect(script).toContain('return $process.ExitCode');
    expect(script).not.toMatch(/&\s*\$ConnectExe/);
    expect(script).not.toContain('$LASTEXITCODE');
    expect(script).toMatch(/\$exitCode = Invoke-Connect @\('--headless', '--run-tests'/);
    expect(script).toContain('[Parameter(Mandatory = $true)][string]$Document');
    expect(script).toContain("'--document', $Document");
    expect(script).toMatch(/exit \$exitCode\s*$/);
  });
});
