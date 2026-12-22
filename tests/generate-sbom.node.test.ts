// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2574 Phase 4 — the CycloneDX SBOM of a customer workspace (§9.2).
 *
 * The fixture is a small lockfile shaped like the core's: three runtime roots (three, echarts,
 * mqtt), a transitive runtime package (`ws` via mqtt) that a devDependency (vitest) ALSO reaches,
 * and a dev-only package. `NPM_FULL_SBOM` is what `npm sbom --package-lock-only --sbom-format
 * cyclonedx` printed for exactly this lockfile (npm 11.20, recorded once; hashes shortened). The
 * shared `ws` is the point: npm's own `--omit=dev` drops it, which is why the generator filters by
 * the lockfile instead (see generate-sbom.mjs). One case runs the real `npm sbom` (lock-only,
 * no network) to keep that contract honest.
 *
 * Runs under `npm run test:node` (`vitest.node.config.ts`).
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SBOM_ARGS,
  WORKSPACE_SBOM_FILES,
  generateSbom,
  runtimePackageIds,
  writeSbom,
  type SbomRunResult,
  type SbomRunner,
} from '../scripts/generate-sbom.mjs';
import { stageFilteredSourceTree } from '../scripts/_workspace-lib.mjs';
import { workspaceFixture } from './helpers/customer-workspace-fixture';

const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));

const MANIFEST = {
  name: 'realvirtual-web', version: '6.9.1',
  dependencies: { three: '0.185.1', echarts: '^6.1.0', mqtt: '^5.15.1' },
  devDependencies: { vitest: '4.0.18' },
};

const pkg = (name: string, version: string, extra: Record<string, unknown> = {}) => ({
  version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, integrity: 'sha512-AAAA', license: 'MIT', ...extra,
});

const LOCK = {
  name: 'realvirtual-web', version: '6.9.1', lockfileVersion: 3, requires: true,
  packages: {
    '': { name: 'realvirtual-web', version: '6.9.1', dependencies: MANIFEST.dependencies, devDependencies: MANIFEST.devDependencies },
    'node_modules/three': pkg('three', '0.185.1'),
    'node_modules/echarts': pkg('echarts', '6.1.0', { dependencies: { zrender: '6.1.0' } }),
    'node_modules/zrender': pkg('zrender', '6.1.0'),
    'node_modules/mqtt': pkg('mqtt', '5.15.1', { dependencies: { ws: '^8.18.3' } }),
    'node_modules/ws': pkg('ws', '8.23.1'),
    'node_modules/vitest': pkg('vitest', '4.0.18', { dev: true, dependencies: { ws: '^8.18.0', tinyspy: '^4.0.0' } }),
    'node_modules/tinyspy': pkg('tinyspy', '4.0.4', { dev: true }),
  },
};

const component = (name: string, version: string, scope: 'required' | 'optional') => ({
  'bom-ref': `${name}@${version}`, type: 'library', name, version, scope, purl: `pkg:npm/${name}@${version}`,
  properties: [], externalReferences: [{ type: 'distribution', url: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz` }],
  hashes: [{ alg: 'SHA-512', content: '0000' }], licenses: [{ license: { id: 'MIT' } }],
});

/** Recorded `npm sbom --package-lock-only --sbom-format cyclonedx` output for LOCK (no --omit). */
function npmFullSbom(timestamp = '2026-11-30T21:01:32.521Z', serial = 'urn:uuid:98d7b114-8476-47b9-ada3-ddf1a7a7490d') {
  return {
    $schema: 'http://cyclonedx.org/schema/bom-1.5.schema.json',
    bomFormat: 'CycloneDX', specVersion: '1.5', serialNumber: serial, version: 1,
    metadata: {
      timestamp, lifecycles: [{ phase: 'pre-build' }], tools: [{ vendor: 'npm', name: 'cli', version: '11.20.0' }],
      component: {
        'bom-ref': 'realvirtual-web@6.9.1', type: 'library', name: 'realvirtual-web', version: '6.9.1', scope: 'required',
        purl: 'pkg:npm/realvirtual-web@6.9.1', properties: [], externalReferences: [],
      },
    },
    components: [
      component('echarts', '6.1.0', 'required'), component('mqtt', '5.15.1', 'required'),
      component('three', '0.185.1', 'required'), component('tinyspy', '4.0.4', 'optional'),
      component('vitest', '4.0.18', 'optional'), component('ws', '8.23.1', 'required'),
      component('zrender', '6.1.0', 'required'),
    ],
    dependencies: [
      { ref: 'realvirtual-web@6.9.1', dependsOn: ['three@0.185.1', 'echarts@6.1.0', 'mqtt@5.15.1', 'vitest@4.0.18'] },
      { ref: 'echarts@6.1.0', dependsOn: ['zrender@6.1.0'] },
      { ref: 'mqtt@5.15.1', dependsOn: ['ws@8.23.1'] },
      { ref: 'three@0.185.1', dependsOn: [] },
      { ref: 'tinyspy@4.0.4', dependsOn: [] },
      { ref: 'vitest@4.0.18', dependsOn: ['ws@8.23.1', 'tinyspy@4.0.4'] },
      { ref: 'ws@8.23.1', dependsOn: [] },
      { ref: 'zrender@6.1.0', dependsOn: [] },
    ],
  };
}

function packageDir(manifest: unknown = MANIFEST, lock: unknown = LOCK) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-sbom-test-'));
  temporary.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2));
  if (lock !== null) writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock, null, 2));
  return dir;
}

function runnerReturning(result: SbomRunResult | (() => SbomRunResult)) {
  const calls: { command: string; args: string[]; cwd: string }[] = [];
  const runner: SbomRunner = (command, args, { cwd }) => {
    calls.push({ command, args, cwd });
    return typeof result === 'function' ? result() : result;
  };
  return { runner, calls };
}
const ok = (body: unknown): SbomRunResult => ({ status: 0, stdout: JSON.stringify(body, null, 2), stderr: '' });

const names = (sbom: { components: { name: string; version: string }[] }) =>
  Object.fromEntries(sbom.components.map((c) => [c.name, c.version]));

describe('generate-sbom (plan-2574 §9.2)', () => {
  it('calls npm sbom lock-only in CycloneDX format, without npm\'s broken --omit=dev', () => {
    const dir = packageDir();
    const { runner, calls } = runnerReturning(ok(npmFullSbom()));
    generateSbom(dir, { runner });
    expect(calls).toEqual([{ command: 'npm', args: [...SBOM_ARGS], cwd: dir }]);
    expect(SBOM_ARGS).toContain('--package-lock-only');
    expect(SBOM_ARGS).not.toContain('--omit=dev');
  });

  it('lists the runtime packages with their lockfile versions and keeps the mqtt -> ws edge', () => {
    const { runner } = runnerReturning(ok(npmFullSbom()));
    const sbom = generateSbom(packageDir(), { runner });
    expect(sbom.bomFormat).toBe('CycloneDX');
    expect(names(sbom)).toEqual({ echarts: '6.1.0', mqtt: '5.15.1', three: '0.185.1', ws: '8.23.1', zrender: '6.1.0' });
    expect(sbom.dependencies.find((d) => d.ref === 'mqtt@5.15.1')?.dependsOn).toEqual(['ws@8.23.1']);
    expect(sbom.dependencies.find((d) => d.ref === 'echarts@6.1.0')?.dependsOn).toEqual(['zrender@6.1.0']);
  });

  it('contains no devDependency, neither as component nor as edge', () => {
    const { runner } = runnerReturning(ok(npmFullSbom()));
    const sbom = generateSbom(packageDir(), { runner });
    const json = JSON.stringify(sbom);
    expect(json).not.toContain('vitest');
    expect(json).not.toContain('tinyspy');
    expect(sbom.dependencies.find((d) => d.ref === 'realvirtual-web@6.9.1')?.dependsOn)
      .toEqual(['three@0.185.1', 'echarts@6.1.0', 'mqtt@5.15.1']);
  });

  it('is reproducible: no timestamp, serial number derived from the content', () => {
    const first = generateSbom(packageDir(), { runner: runnerReturning(ok(npmFullSbom())).runner });
    const second = generateSbom(packageDir(), {
      runner: runnerReturning(ok(npmFullSbom('2027-01-01T00:00:00.000Z', 'urn:uuid:00000000-0000-4000-8000-000000000000'))).runner,
    });
    expect(first.metadata.timestamp).toBeUndefined();
    expect(first.serialNumber).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it('an empty SBOM fails for a package with runtime dependencies', () => {
    const empty = { ...npmFullSbom(), components: [], dependencies: [{ ref: 'realvirtual-web@6.9.1', dependsOn: [] }] };
    const { runner } = runnerReturning(ok(empty));
    expect(() => generateSbom(packageDir(), { runner })).toThrow(/missing from the SBOM.*echarts@6\.1\.0/);
  });

  it('an empty lockfile with no runtime dependencies yields a valid empty SBOM', () => {
    const manifest = { name: 'core', version: '1.0.0' };
    const body = { ...npmFullSbom(), components: [], dependencies: [{ ref: 'core@1.0.0', dependsOn: [] }] };
    const sbom = generateSbom(packageDir(manifest, { lockfileVersion: 3 }), { runner: runnerReturning(ok(body)).runner });
    expect(sbom.components).toEqual([]);
  });

  it('an SBOM that does not match the lockfile (e.g. read from node_modules) is rejected', () => {
    const body = npmFullSbom();
    body.components = body.components.map((c) => (c.name === 'ws' ? component('ws', '9.9.9', 'required') : c));
    const { runner } = runnerReturning(ok(body));
    expect(() => generateSbom(packageDir(), { runner })).toThrow(/ws@8\.23\.1/);
  });

  it('a forbidden scope (the pruned @nvidia packages) fails the SBOM', () => {
    const lock = structuredClone(LOCK) as { packages: Record<string, any> };
    lock.packages[''].dependencies['@nvidia/streaming'] = '1.0.0';
    lock.packages['node_modules/@nvidia/streaming'] = pkg('@nvidia/streaming', '1.0.0');
    const body = npmFullSbom();
    body.components.push(component('@nvidia/streaming', '1.0.0', 'required'));
    const { runner } = runnerReturning(ok(body));
    expect(() => generateSbom(packageDir(MANIFEST, lock), { runner, forbiddenPrefixes: ['@nvidia/'] }))
      .toThrow(/forbidden package.*@nvidia\/streaming@1\.0\.0/);
  });

  describe('every failure throws', () => {
    it('npm sbom exits non-zero', () => {
      const { runner } = runnerReturning({ status: 1, stdout: '', stderr: 'npm error code EUSAGE\nA package lock is required' });
      expect(() => generateSbom(packageDir(), { runner })).toThrow(/npm sbom failed.*EUSAGE/);
    });
    it('npm cannot be started', () => {
      const { runner } = runnerReturning({ status: null, error: new Error('spawn npm ENOENT') });
      expect(() => generateSbom(packageDir(), { runner })).toThrow(/could not be started/);
    });
    it('broken JSON', () => {
      const { runner } = runnerReturning({ status: 0, stdout: '{"bomFormat":', stderr: '' });
      expect(() => generateSbom(packageDir(), { runner })).toThrow(/broken JSON/);
    });
    it('not a CycloneDX document', () => {
      const { runner } = runnerReturning(ok({ spdxVersion: 'SPDX-2.3' }));
      expect(() => generateSbom(packageDir(), { runner })).toThrow(/CycloneDX/);
    });
    it('no lockfile', () => {
      const { runner, calls } = runnerReturning(ok(npmFullSbom()));
      expect(() => generateSbom(packageDir(MANIFEST, null), { runner })).toThrow(/no package-lock\.json/);
      expect(calls).toEqual([]);
    });
  });

  it('runtimePackageIds ignores dev and unreachable (extraneous) lockfile entries', () => {
    const lock = structuredClone(LOCK) as { packages: Record<string, any> };
    lock.packages['node_modules/orphan'] = pkg('orphan', '1.0.0');
    expect([...runtimePackageIds(lock)].sort()).toEqual(['echarts@6.1.0', 'mqtt@5.15.1', 'three@0.185.1', 'ws@8.23.1', 'zrender@6.1.0']);
  });

  it('writeSbom writes pretty JSON and creates the directory', () => {
    const out = join(packageDir(), 'sbom', 'x.cdx.json');
    writeSbom(join(out, '..', '..'), out, { runner: runnerReturning(ok(npmFullSbom())).runner });
    const written = JSON.parse(readFileSync(out, 'utf8'));
    expect(written.components.map((c: { name: string }) => c.name)).toContain('ws');
    expect(readFileSync(out, 'utf8').endsWith('\n')).toBe(true);
  });

  it('real npm sbom (lock-only, no network): node_modules does not change the result', () => {
    const dir = packageDir();
    // A different installed ws must be ignored: the SBOM describes the lockfile.
    mkdirSync(join(dir, 'node_modules', 'ws'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'ws', 'package.json'), JSON.stringify({ name: 'ws', version: '9.9.9' }));
    const sbom = generateSbom(dir);
    expect(names(sbom)).toEqual({ echarts: '6.1.0', mqtt: '5.15.1', three: '0.185.1', ws: '8.23.1', zrender: '6.1.0' });
    expect(sbom.dependencies.find((d) => d.ref === 'mqtt@5.15.1')?.dependsOn).toEqual(['ws@8.23.1']);
  }, 60_000);
});

describe('workspace staging writes the SBOMs (plan-2574 Phase 4)', () => {
  const stage = (extra: Record<string, unknown> = {}) => {
    const { core, privateRoot, delivery } = workspaceFixture(temporary);
    const staged = stageFilteredSourceTree({ coreRoot: core, privateRoot, projectKey: 'acme', profile: delivery, delivery, ...extra });
    temporary.push(staged.workspaceRoot);
    return staged;
  };

  it('writes both SBOMs from the staged packages; the private one from the pruned lockfile', () => {
    const calls: string[] = [];
    const staged = stage({
      sbomRunner: (command: string, args: string[], { cwd }: { cwd: string }) => {
        calls.push(cwd);
        // Answer like npm would, from the staged lockfile it is pointed at.
        const lock = JSON.parse(readFileSync(join(cwd, 'package-lock.json'), 'utf8'));
        const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
        const entries = Object.entries(lock.packages ?? {}).filter(([key]) => key.startsWith('node_modules/'));
        return ok({
          bomFormat: 'CycloneDX', specVersion: '1.5', serialNumber: 'urn:uuid:x', version: 1,
          metadata: { timestamp: 'now', component: { 'bom-ref': `${manifest.name}@${manifest.version}` } },
          components: entries.map(([key, entry]) => component(key.slice('node_modules/'.length), (entry as { version: string }).version, 'required')),
          dependencies: [{ ref: `${manifest.name}@${manifest.version}`, dependsOn: [] }],
        });
      },
    });
    expect(calls).toEqual([staged.coreRoot, staged.privateRoot]);
    const core = JSON.parse(readFileSync(join(staged.workspaceRoot, ...WORKSPACE_SBOM_FILES.core.split('/')), 'utf8'));
    const priv = JSON.parse(readFileSync(join(staged.workspaceRoot, ...WORKSPACE_SBOM_FILES.private.split('/')), 'utf8'));
    expect(core.bomFormat).toBe('CycloneDX');
    expect(priv.components.map((c: { name: string }) => c.name)).toEqual(['safe']);
    expect(JSON.stringify(priv)).not.toMatch(/@nvidia|nvidia-only/);
    expect(readFileSync(join(staged.workspaceRoot, 'README.md'), 'utf8')).toContain(WORKSPACE_SBOM_FILES.core);
  });

  it('a failing SBOM generation stops the staging (and with it the delivery)', () => {
    const { core, privateRoot, delivery } = workspaceFixture(temporary);
    const failing: SbomRunner = () => ({ status: 1, stdout: '', stderr: 'npm error code E500' });
    expect(() => stageFilteredSourceTree({ coreRoot: core, privateRoot, projectKey: 'acme', profile: delivery, delivery, sbomRunner: failing }))
      .toThrow(/Workspace SBOM generation failed.*E500/);
  });

  it('a CDN staging without workspace files writes no SBOM and never calls npm', () => {
    let called = false;
    const staged = stage({ workspaceFiles: false, sbomRunner: () => { called = true; return { status: 1 }; } });
    expect(called).toBe(false);
    expect(existsSync(join(staged.workspaceRoot, 'sbom'))).toBe(false);
  });
});
