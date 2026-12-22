// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { build } from 'vite';
// @ts-expect-error — shared JavaScript build helper has no declaration file.
import { createEmbedProWasmUrlPlugin } from '../scripts/embed-pro-config.mjs';
import { cleanModuleId, createPackageRootResolver, createThirdPartyNotices } from '../scripts/vite-plugin-third-party-notices.mjs';
import { createWasmNotices, componentsFromWasmSidecar, validateWasmCrates } from '../scripts/lib/rv-wasm-notices.mjs';
import { renderNotices, type ThirdPartyComponent } from '../scripts/lib/rv-third-party-notices.mjs';

const ROOT = resolve(__dirname, '..');
const FIXTURE = join(ROOT, 'tests/fixtures/notices-wasm/minimal.wasm');
let root: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rv-wasm-notices-')));
  write('package.json', JSON.stringify({ name: 'realvirtual-web', type: 'module', version: '1.0.0' }));
  write('policy.json', JSON.stringify({ allowed: ['MIT', 'Apache-2.0'], dynamicOnly: ['LGPL-2.1-only'], exceptions: [], vendorTerms: [] }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(rel: string, value: string | Buffer) {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
  return path;
}

function wasm(rel = 'src/core/import/rv_mesh_weld.wasm', names = ['fixture-crate']) {
  const path = write(rel, readFileSync(FIXTURE));
  const stem = rel.slice(0, -5).split('/').pop();
  const deps = names.map(name => {
    const licenseFile = `${stem}.licenses/${name}-1.0.0/LICENSE`;
    write(join(dirname(rel), licenseFile), readFileSync(join(ROOT, 'third-party/license-texts/MIT.txt'), 'utf8'));
    return { name, version: '1.0.0', license: 'MIT', source: 'https://example.invalid/crate',
      copyright: 'Copyright Fixture Author', licenseFiles: [licenseFile] };
  });
  write(`${rel}.json`, JSON.stringify({ sha256: createHash('sha256').update(readFileSync(path)).digest('hex'), deps }));
  return path;
}

function notices(mode: 'enforce' | 'warn' = 'enforce') {
  return createThirdPartyNotices({ rootDir: root, mode, tier: 'public',
    policies: [{ path: join(root, 'policy.json'), scope: 'public' }],
    manualComponents: join(root, 'manual.json') });
}

async function buildFixture({ library = false, worker = false, mode = 'enforce' }: {
  library?: boolean; worker?: boolean; mode?: 'enforce' | 'warn';
} = {}) {
  // An empty manual list is explicit: a missing/unreadable list must fail independently.
  write('manual.json', '[]');
  write('src/main.js', worker
    ? "export const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });"
    : "import url from './core/import/rv_mesh_weld.wasm?url'; export const wasmUrl = url; console.log(url);");
  if (worker) write('src/worker.js', "import url from './core/import/rv_mesh_weld.wasm?url'; self.postMessage(url);");
  const n = notices(mode);
  await build({ root, configFile: false, logLevel: 'silent', publicDir: false,
    plugins: [n.plugin()], worker: { format: 'es', plugins: () => [n.workerPlugin()] },
    build: { minify: false, assetsInlineLimit: 0, outDir: join(root, 'dist'),
      ...(library ? { lib: { entry: join(root, 'src/main.js'), formats: ['es'], fileName: () => 'embed.js' } }
        : { rollupOptions: { input: join(root, 'src/main.js') } }) } });
  return { txt: readFileSync(join(root, 'dist/THIRD-PARTY-NOTICES.txt'), 'utf8'),
    json: JSON.parse(readFileSync(join(root, 'dist/third-party-notices.json'), 'utf8')) };
}

describe('WASM sidecars and rendered crate coverage (plan-2651)', () => {
  it('rejects a missing sidecar and a stale sha256', async () => {
    const path = wasm();
    rmSync(`${path}.json`);
    await expect(buildFixture()).rejects.toThrow(/own WASM requires a sidecar/);
    wasm();
    writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.from([0, 1, 0])]));
    await expect(buildFixture()).rejects.toThrow(/sha256 mismatch/);
  });

  it('requires every original licenseFiles[] file even when the crate name remains', () => {
    const path = wasm();
    const sidecar = JSON.parse(readFileSync(`${path}.json`, 'utf8'));
    rmSync(join(dirname(path), sidecar.deps[0].licenseFiles[0]));
    expect(() => componentsFromWasmSidecar(path)).toThrow(/ENOENT/);
  });

  it('canonical fallback requires a reason; a missing licenseFiles[] field is invalid', () => {
    const path = wasm();
    const data = JSON.parse(readFileSync(`${path}.json`, 'utf8'));
    data.deps[0].licenseFiles = [];
    data.deps[0].licenseText = 'canonical';
    writeFileSync(`${path}.json`, JSON.stringify(data));
    expect(() => componentsFromWasmSidecar(path)).toThrow(/original texts/);
    data.deps[0].licenseTextReason = 'The installed crate supplies no original licence file.';
    writeFileSync(`${path}.json`, JSON.stringify(data));
    expect(componentsFromWasmSidecar(path)[0].licenseText).toContain('Permission');
    delete data.deps[0].licenseFiles;
    writeFileSync(`${path}.json`, JSON.stringify(data));
    expect(() => componentsFromWasmSidecar(path)).toThrow(/licenseFiles/);
  });

  it('names the one missing crate, even when similarly named crates remain', () => {
    const path = wasm(undefined, ['cadmpeg-core', 'cadmpeg-codec-nx']);
    const components = componentsFromWasmSidecar(path);
    const expected = components.map(({ name, version }) => ({ name, version, source: path }));
    const text = renderNotices({ product: 'Fixture', components, mode: 'enforce' });
    expect(validateWasmCrates(text, expected)).toEqual([]);
    const altered = text.replace(/^cadmpeg-core 1\.0\.0\n/m, '').replace(/^- cadmpeg-core 1\.0\.0.*\n/m, '');
    expect(altered).toContain('cadmpeg-codec-nx');
    expect(validateWasmCrates(altered, expected)).toEqual([expect.stringContaining('cadmpeg-core 1.0.0')]);
  });

  it('appends noticeFile relative to the sidecar and preserves original NOTICE content', () => {
    const path = wasm();
    const data = JSON.parse(readFileSync(`${path}.json`, 'utf8'));
    write('src/core/import/vendor-notice.txt', 'Modified vendor copy — fixture attribution');
    data.noticeFile = 'vendor-notice.txt';
    writeFileSync(`${path}.json`, JSON.stringify(data));
    const text = renderNotices({ product: 'Fixture', components: componentsFromWasmSidecar(path), mode: 'enforce' });
    expect(text).toContain('NOTICE:\nModified vendor copy — fixture attribution');
  });

  it('a real library build inlines the WASM but still requires rv_mesh_weld.wasm.json', async () => {
    const path = wasm();
    const { json } = await buildFixture({ library: true });
    expect(readFileSync(join(root, 'dist/embed.js'), 'utf8')).toMatch(/data:application\/wasm;base64/);
    expect(json.components.map((c: { name: string }) => c.name)).toContain('fixture-crate');
    rmSync(`${path}.json`);
    await expect(buildFixture({ library: true })).rejects.toThrow(/rv_mesh_weld\.wasm\.json/);
  }, 120_000);

  it('checks ?url modules and assets in the separate worker build', async () => {
    const path = wasm();
    const { txt } = await buildFixture({ worker: true });
    expect(txt).toContain('fixture-crate 1.0.0');
    rmSync(`${path}.json`);
    await expect(buildFixture({ worker: true })).rejects.toThrow(/own WASM requires a sidecar/);
  }, 120_000);

  it('warn mode emits an incomplete inventory, while enforce refuses the same WASM', async () => {
    const path = wasm();
    rmSync(`${path}.json`);
    const { txt, json } = await buildFixture({ mode: 'warn' });
    expect(txt).toContain('INCOMPLETE');
    expect(json.incomplete.join('\n')).toContain('requires a sidecar');
    await expect(buildFixture()).rejects.toThrow(/requires a sidecar/);
  }, 120_000);
});

describe('WASM origin classification', () => {
  it('an embed-pro style virtual module and a publicDir WASM retain their origins in a real build', async () => {
    write('manual.json', '[]');
    const sourcePath = wasm('src/virtual-kernel.wasm');
    wasm('public/public-kernel.wasm', ['public-crate']);
    write('src/main.js', "import url from './virtual-kernel.wasm?url'; console.log(url);");
    const n = notices();
    await build({ root, configFile: false, logLevel: 'silent', publicDir: 'public',
      // Exercise the production load hook: emitFile({ name }) has no final name yet.
      plugins: [createEmbedProWasmUrlPlugin(n), n.plugin()],
      build: { minify: false, outDir: join(root, 'dist'),
        lib: { entry: join(root, 'src/main.js'), formats: ['es'], fileName: () => 'embed.js' },
        rollupOptions: { output: { assetFileNames: 'assets/[name]-[hash][extname]' } } } });
    const assets = readdirSync(join(root, 'dist/assets')).filter(name => /^rv_kinematic_solver-.+\.wasm$/.test(name));
    expect(assets).toHaveLength(1);
    expect(readFileSync(join(root, 'dist/assets', assets[0]))).toEqual(readFileSync(sourcePath));
    expect(readFileSync(join(root, 'dist/embed.js'), 'utf8')).toContain(assets[0]);
    const json = JSON.parse(readFileSync(join(root, 'dist/third-party-notices.json'), 'utf8'));
    expect(json.components.map((c: { name: string }) => c.name)).toEqual(['fixture-crate', 'public-crate']);
  }, 120_000);

  it('Draco and OCCT emitters register sources before the notices plugin matches the manual entries', async () => {
    write('manual.json', JSON.stringify(['draco', 'occt'].map(name => ({ name: `${name}-manual`, version: '1.0.0', license: 'MIT', match: [`${name}/*.wasm`] }))));
    write('src/main.js', 'console.log("fixture");');
    for (const name of ['draco', 'occt']) {
      write(`node_modules/${name}/package.json`, JSON.stringify({ name, version: '1.0.0' }));
      write(`node_modules/${name}/decoder.wasm`, readFileSync(FIXTURE));
    }
    const n = notices();
    await build({ root, configFile: false, publicDir: false, logLevel: 'silent',
      plugins: [{ name: 'fixture-loose-wasm', generateBundle() {
        for (const name of ['draco', 'occt']) {
          const path = join(root, `node_modules/${name}/decoder.wasm`);
          n.registerAssetOrigin(`${name}/decoder.wasm`, path);
          this.emitFile({ type: 'asset', fileName: `${name}/decoder.wasm`, source: readFileSync(path) });
        }
      } }, n.plugin()],
      build: { outDir: join(root, 'dist'), rollupOptions: { input: join(root, 'src/main.js') } } });
    expect(readFileSync(join(root, 'dist/THIRD-PARTY-NOTICES.txt'), 'utf8')).toContain('occt-manual 1.0.0');
  }, 120_000);

  function collect(registry: ReturnType<typeof createWasmNotices>, components: Array<Pick<ThirdPartyComponent, 'name' | 'version' | 'origin'>> = [], manual: Array<Record<string, unknown>> = []) {
    const problems: string[] = [];
    const added = registry.collect({ components, manual, problems, packageRootOf: createPackageRootResolver(),
      firstPartyNames: new Set(['realvirtual-web']) });
    return { problems, added };
  }

  it('requires a sidecar for our package below node_modules/.cache/rv-embed-filtered-stage', () => {
    const staged = 'node_modules/.cache/rv-embed-filtered-stage';
    write(`${staged}/package.json`, '{"name":"realvirtual-web","version":"1.0.0"}');
    const path = wasm(`${staged}/src/kernel.wasm`);
    rmSync(`${path}.json`);
    const registry = createWasmNotices();
    registry.recordModule(`${path}?init`, cleanModuleId);
    expect(collect(registry).problems.join('\n')).toContain('own WASM requires a sidecar');
  });

  it('accepts npm WASM without a sidecar only for the exact generated package/version', () => {
    write('node_modules/mujoco-fixture/package.json', '{"name":"mujoco-fixture","version":"2.0.0"}');
    const path = write('node_modules/mujoco-fixture/module.wasm', readFileSync(FIXTURE));
    const registry = createWasmNotices();
    registry.registerAssetOrigin('mujoco.wasm', path);
    expect(collect(registry).problems.join('\n')).toContain('no generated notices entry');
    expect(collect(registry, [{ name: 'mujoco-fixture', version: '1.0.0', origin: 'npm' }]).problems).toHaveLength(1);
    expect(collect(registry, [{ name: 'mujoco-fixture', version: '2.0.0', origin: 'npm' }]).problems).toEqual([]);
  });

  it.each(['draco', 'occt'])('accepts %s emitter origins only with a matched, generated manual entry', name => {
    write(`node_modules/${name}/package.json`, JSON.stringify({ name, version: '1.0.0' }));
    const path = write(`node_modules/${name}/decoder.wasm`, readFileSync(FIXTURE));
    const registry = createWasmNotices();
    registry.registerAssetOrigin(`${name}/decoder.wasm`, path);
    const manual = [{ name: `${name}-manual`, version: '1.0.0', match: [`${name}/*.wasm`] }];
    expect(collect(registry, [], manual).problems).toHaveLength(1);
    expect(collect(registry, [{ name: `${name}-manual`, version: '1.0.0', origin: 'manual' }], manual).problems).toEqual([]);
  });

  it('unknown emitted WASM origins fail, and changed emitted bytes fail despite a known source', () => {
    const registry = createWasmNotices();
    registry.recordBundle({ asset: { type: 'asset', fileName: 'unknown.wasm', source: readFileSync(FIXTURE) } }, { rootDir: root, cleanModuleId });
    expect(collect(registry).problems.join('\n')).toContain('no known origin');
    const path = wasm();
    registry.registerAssetOrigin('unknown.wasm', path);
    registry.recordBundle({ asset: { type: 'asset', fileName: 'unknown.wasm', source: Buffer.from('changed') } }, { rootDir: root, cleanModuleId });
    expect(collect(registry).problems.join('\n')).toContain('differs from its origin');
  });

  it('unregistered virtual WASM and data-URL modules have no known origin', () => {
    for (const id of ['\0unregistered.wasm?url', 'data:application/wasm;base64,AGFzbQEAAAA=']) {
      const registry = createWasmNotices();
      registry.recordModule(id, cleanModuleId);
      expect(collect(registry).problems.join('\n')).toContain('no known origin');
    }
  });

  it('does not inspect unused WASM fixtures merely because they exist on disk', () => {
    copyFileSync(FIXTURE, join(root, 'unused.wasm'));
    expect(collect(createWasmNotices()).problems).toEqual([]);
  });
});
