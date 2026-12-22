// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * contract-tier-boundary rule 4 — a project plugin's TypeScript never reaches a production bundle.
 *
 * The model plugin manager used to import every `projects/<p>/plugins/**` file a second time with
 * `query: '?raw'`, gated only by `__RV_HAS_PRIVATE__`. `eager: false` does not stop Vite from
 * emitting a chunk per matched file, and that chunk is the file's full text as a JS string, so
 * deploy:private, customer delivery and the CONNECT `-Project` bundle carried the source of every
 * project plugin. The manager now reads the source only on the dev server; production gets two
 * answers per file (declared models, the register/unregister exports) extracted at build time.
 *
 * Round 2 (Freigabepruefung): `import.meta.env.DEV` alone is not a gate, because a delivery build
 * that inherits NODE_ENV=development has DEV true. The raw globs are bound to `__RV_DEV_SERVER__`
 * too, which only vite.config.ts defines true and only for `command === 'serve'`.
 *
 * Layers, cheapest first:
 *  1. the build-time extractor reads the AST: it agrees with the dev-server regexes on the spellings
 *     that occur, and ignores comments and interpolated template literals;
 *  2. configuration: every config that compiles the manager defines the dev-server flag and registers
 *     BOTH metadata loaders; the manager's queries have no `&raw` fallback;
 *  3. the loaders answer completely and refuse (abort the build) instead of falling back to the text;
 *  4. a MINIMAL Vite build of a synthetic workspace;
 *  5. the REAL `vite.config.ts` with a NODE_ENV=development that was inherited, over the manager's own
 *     glob declarations and a synthetic workspace with a `.ts` AND a `.tsx` plugin: no marker in any
 *     emitted file, both metadata functions still answer; the control build with the dev-server flag
 *     forced on DOES carry the marker (so "absent" means eliminated, not "never built");
 *  6. `runBuild` pins NODE_ENV=production for the bundle step only;
 *  7. `assertNoPublishableSource` refuses a bundle that embeds module source as a string and accepts
 *     the real `dist` / `dist-embed` of this checkout when they exist.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { declaredModelsIn, scanPluginExportsIn } from '../src/core/rv-model-plugin-manager';
import { extractPluginSourceMeta } from '../scripts/_rv-plugin-source-meta.mjs';
import { modelNamesPlugin, pluginMetadataGuardPlugin, pluginSourceMetaPlugin } from '../scripts/vite-plugin-bundled-documents.mjs';
import { assertNoPublishableSource, hasEmbeddedTypeScriptSource } from '../scripts/_rv-publishable-source.mjs';
import { runBuild } from '../scripts/_workspace-lib.mjs';

const CORE = resolve(__dirname, '..');
const MARKER = 'SOURCE-ONLY-MARKER-7c1e4b';
const TYPE_MARKER = 'SourceOnlyShape7c1e4b';

const AGGREGATOR = `// ${MARKER}
import { helper } from './helper';
export const models = ['Alpha', "Beta"] as const;
export function registerModelPlugins(viewer: unknown) { helper(viewer); }
export function unregisterModelPlugins(viewer: unknown) { helper(viewer); }
`;
const HELPER = `/* ${MARKER} */
export function helper(viewer: unknown): void { void viewer; }
`;

describe('build-time plugin metadata = dev-server answers', () => {
  const fixtures: Record<string, string> = {
    aggregator: AGGREGATOR,
    helper: HELPER,
    'const spelling': 'export const models = [`One`];\nexport const registerModelPlugins = () => {};\nexport const unregisterModelPlugins = () => {};',
    'register only': 'export async function registerModelPlugins() {}',
    'object spelling': 'const x = { models: [\'A\'] };',
    empty: '',
  };
  for (const [name, source] of Object.entries(fixtures)) {
    it(`agrees on: ${name}`, () => {
      const meta = extractPluginSourceMeta(source);
      const scan = scanPluginExportsIn(source);
      expect(meta.declaredModels).toEqual(declaredModelsIn(source));
      expect(meta.hasRegister).toBe(scan.hasRegister);
      expect(meta.hasUnregister).toBe(scan.hasUnregister);
    });
  }

  it('reads the aggregator the way the migration needs it', () => {
    expect(extractPluginSourceMeta(AGGREGATOR)).toEqual({
      declaredModels: ['Alpha', 'Beta'], hasRegister: true, hasUnregister: true,
    });
  });

  it('parses a .ts file as TypeScript (generic arrow before the exports) and a .tsx file as TSX', () => {
    const generic = ["const id = <T>(a: T) => a;", "export const models = ['G'];", 'export function registerModelPlugins() {}', 'export function unregisterModelPlugins() {}'].join(String.fromCharCode(10));
    expect(extractPluginSourceMeta(generic, '/p/plugins/a.ts')).toEqual({ declaredModels: ['G'], hasRegister: true, hasUnregister: true });
    const jsx = ['const el = <div>{1}</div>;', "export const models = ['J'];", 'export function registerModelPlugins() {}'].join(String.fromCharCode(10));
    expect(extractPluginSourceMeta(jsx, '/p/plugins/b.tsx')).toEqual({ declaredModels: ['J'], hasRegister: true, hasUnregister: false });
  });

  it('reads static string literals only: no interpolation, no comment', () => {
    expect(extractPluginSourceMeta('export const models = [`A${x}`, `B`, \'C\', "D", other];').declaredModels)
      .toEqual(['B', 'C', 'D']);
    expect(extractPluginSourceMeta('// models: [\'Commented\']\n/* models = ["Block"] */\nexport const models = [\'Real\'];').declaredModels)
      .toEqual(['Real']);
    expect(extractPluginSourceMeta('const s = "models: [\'InString\']";').declaredModels).toEqual([]);
    expect(extractPluginSourceMeta('export default { models: [\'Obj\'] satisfies string[] };').declaredModels).toEqual(['Obj']);
  });

  it('knows indented, destructured and re-exported register/unregister exports', () => {
    const meta = (s: string) => extractPluginSourceMeta(s);
    expect(meta('  export function registerModelPlugins() {}').hasRegister).toBe(true);
    expect(meta('export const { registerModelPlugins, unregisterModelPlugins: u } = impl;').hasRegister).toBe(true);
    expect(meta('export const { x: unregisterModelPlugins } = impl;').hasUnregister).toBe(true);
    expect(meta('function r() {}\nexport { r as registerModelPlugins };').hasRegister).toBe(true);
    expect(meta('export { unregisterModelPlugins } from "./other";').hasUnregister).toBe(true);
    // Not exports: a comment, a string, a local function.
    expect(meta('// export function registerModelPlugins() {}').hasRegister).toBe(false);
    expect(meta('const s = "export function registerModelPlugins() {}";').hasRegister).toBe(false);
    expect(meta('function registerModelPlugins() {}').hasRegister).toBe(false);
  });
});

describe('configuration that keeps the raw source out of every build', () => {
  const read = (file: string) => readFileSync(join(CORE, file), 'utf8');
  const MANAGER = read('src/core/rv-model-plugin-manager.ts');

  it('no manager query falls back to the raw text', () => {
    for (const query of MANAGER.match(/query:\s*'\?[^']+'/g) ?? []) {
      if (query.includes('rv-')) expect(query, 'a metadata query must not carry &raw').not.toMatch(/raw/);
    }
    expect(MANAGER).not.toMatch(/\?rv-[a-z-]+&raw/);
  });

  it('every config that defines __RV_HAS_PRIVATE__ defines the dev-server flag; only serve sets it true', () => {
    const configs = ['vite.config.ts', 'vite.embed.config.ts', 'scripts/embed-pro-config.mjs', 'vitest.node.config.ts'];
    for (const file of configs) {
      expect(read(file), `${file} lacks __RV_DEV_SERVER__`).toContain('__RV_DEV_SERVER__');
    }
    expect(read('vite.config.ts')).toContain("__RV_DEV_SERVER__: JSON.stringify(command === 'serve')");
    expect(read('vite.embed.config.ts')).toContain("__RV_DEV_SERVER__: 'false'");
    expect(read('scripts/embed-pro-config.mjs')).toContain("__RV_DEV_SERVER__: 'false'");
  });

  it('every config that compiles the manager registers BOTH metadata loaders', () => {
    for (const file of ['vite.config.ts', 'vite.embed.config.ts', 'scripts/embed-pro-config.mjs', 'vitest.node.config.ts']) {
      const text = read(file);
      expect(text, `${file} lacks modelNamesPlugin()`).toMatch(/modelNamesPlugin\(\)/);
      expect(text, `${file} lacks pluginSourceMetaPlugin()`).toMatch(/pluginSourceMetaPlugin\(\)/);
    }
  });
});

describe('the metadata loaders answer completely or abort', () => {
  let root = '';
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'rv-plugin-loader-'));
    writeFileSync(join(root, 'plugin.ts'), AGGREGATOR);
    writeFileSync(join(root, 'data.json'), '{"a":1}');
  });
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  const codeOf = (result: unknown): string => ([result].flat() as Array<{ output: Array<{ code?: string }> }>)
    .flatMap(r => r.output).map(o => o.code ?? '').join('\n');
  const run = (entry: string, plugins: unknown[]) => build({
    root, configFile: false, logLevel: 'silent', mode: 'production', plugins: plugins as never,
    define: { 'import.meta.env.DEV': 'false' },
    build: {
      outDir: join(root, `o-${Math.random().toString(36).slice(2)}`), minify: false, write: false,
      lib: { entry, formats: ['es'], fileName: 'x' },
    },
  });

  it('?rv-plugin-meta emits the answers and not one character of the file', async () => {
    writeFileSync(join(root, 'e1.ts'), "export { default } from './plugin.ts?rv-plugin-meta';");
    const code = codeOf(await run(join(root, 'e1.ts'), [pluginSourceMetaPlugin()]));
    expect(code).toContain('Alpha');
    expect(code).not.toContain(MARKER);
    expect(code).not.toContain('helper(viewer)');
  });

  it('?rv-model-names emits the names and not the file', async () => {
    mkdirSync(join(root, 'p'), { recursive: true });
    writeFileSync(join(root, 'p/index.ts'), AGGREGATOR);
    writeFileSync(join(root, 'e2.ts'), "export { default } from './p/index.ts?rv-model-names';");
    const code = codeOf(await run(join(root, 'e2.ts'), [modelNamesPlugin()]));
    expect(code).toContain('Beta');
    expect(code).not.toContain(MARKER);
  });

  it('a build WITHOUT the loader for the query fails instead of bundling the real plugin module', async () => {
    writeFileSync(join(root, 'e5.ts'), "export { default } from './plugin.ts?rv-plugin-meta';");
    await expect(run(join(root, 'e5.ts'), [pluginMetadataGuardPlugin()])).rejects.toThrow(/no loader answered/);
    writeFileSync(join(root, 'e6.ts'), "export { default } from './p/index.ts?rv-model-names';");
    await expect(run(join(root, 'e6.ts'), [pluginMetadataGuardPlugin()])).rejects.toThrow(/no loader answered/);
  });

  it('two OVERLAPPING builds in one process: the one without the loader fails, the one with it succeeds', async () => {
    writeFileSync(join(root, 'e7.ts'), "export { default } from './plugin.ts?rv-plugin-meta';");
    writeFileSync(join(root, 'e8.ts'), "export { default } from './plugin.ts?rv-plugin-meta';");
    const results = await Promise.allSettled([
      run(join(root, 'e7.ts'), [pluginSourceMetaPlugin()]),
      run(join(root, 'e8.ts'), [pluginMetadataGuardPlugin()]),
    ]);
    expect(results[0].status).toBe('fulfilled');
    expect(codeOf((results[0] as PromiseFulfilledResult<unknown>).value)).toContain('Alpha');
    expect(results[1].status).toBe('rejected');
    expect(String((results[1] as PromiseRejectedResult).reason)).toMatch(/no loader answered/);
  });

  it('the original module is never loaded for an unanswered query (it throws in load, not after it)', async () => {
    writeFileSync(join(root, 'e9.ts'), "export { default } from './plugin.ts?rv-plugin-meta';");
    let loaded = false;
    const spy = { name: 'spy-load', enforce: 'post', load(id: string) { if (/plugin\.ts/.test(id)) loaded = true; return null; }, transform(_c: string, id: string) { if (/plugin\.ts/.test(id)) loaded = true; return null; } };
    await expect(run(join(root, 'e9.ts'), [pluginMetadataGuardPlugin(), spy])).rejects.toThrow(/no loader answered/);
    expect(loaded).toBe(false);
  });

  it('a query the loader cannot answer aborts the build instead of falling back to the text', async () => {
    writeFileSync(join(root, 'e3.ts'), "export { default } from './data.json?rv-plugin-meta';");
    await expect(run(join(root, 'e3.ts'), [pluginSourceMetaPlugin()])).rejects.toThrow(/refusing to fall back/);
    writeFileSync(join(root, 'e4.ts'), "export { default } from './plugin.ts?rv-model-names';");
    await expect(run(join(root, 'e4.ts'), [modelNamesPlugin()])).rejects.toThrow(/refusing to fall back/);
  });
});

describe('a minimal production build of a synthetic workspace', () => {
  let root = '';

  /** Every emitted file of one build, concatenated. */
  async function emitted(entry: string, define: Record<string, string>): Promise<string> {
    const outDir = join(root, `out-${Math.random().toString(36).slice(2)}`);
    writeFileSync(join(root, 'entry.ts'), entry);
    await build({
      root,
      configFile: false,
      logLevel: 'silent',
      mode: 'production',
      define,
      plugins: [pluginSourceMetaPlugin(), modelNamesPlugin()],
      build: {
        outDir, emptyOutDir: true, minify: false, sourcemap: false, write: true,
        lib: { entry: join(root, 'entry.ts'), formats: ['es'], fileName: 'entry' },
      },
    });
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
      .flatMap(e => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
    return walk(outDir).map(f => readFileSync(f, 'utf8')).join('\n----\n');
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'rv-plugin-src-'));
    mkdirSync(join(root, 'projects/proj/plugins'), { recursive: true });
    writeFileSync(join(root, 'projects/proj/plugins/index.ts'), AGGREGATOR);
    writeFileSync(join(root, 'projects/proj/plugins/helper.ts'), HELPER);
  }, 60_000);
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  const GLOB = "'./projects/*/plugins/**/*.ts'";
  const SHAPE = [
    `export const exec = import.meta.glob(${GLOB}, { eager: false });`,
    `export const raw = import.meta.env.DEV && __RV_DEV_SERVER__ ? import.meta.glob(${GLOB}, { eager: false, query: '?raw', import: 'default' }) : {};`,
    `export const meta = !(import.meta.env.DEV && __RV_DEV_SERVER__) ? import.meta.glob(${GLOB}, { eager: false, query: '?rv-plugin-meta', import: 'default' }) : {};`,
  ].join('\n');

  it('control: an ungated ?raw glob DOES ship the source (the probe can see the marker)', async () => {
    const out = await emitted(
      `export const raw = import.meta.glob(${GLOB}, { eager: false, query: '?raw', import: 'default' });`,
      { 'import.meta.env.DEV': 'false' },
    );
    expect(out).toContain(MARKER);
  }, 60_000);

  it('the production shape carries no source text in any chunk, even with DEV true (inherited NODE_ENV)', async () => {
    const out = await emitted(SHAPE, { 'import.meta.env.DEV': 'true', '__RV_DEV_SERVER__': 'false' });
    expect(out).not.toContain(MARKER);
    expect(out).not.toContain('void viewer');
    // The answers are there: the declared models and the two export flags of the aggregator.
    expect(out).toContain('"Alpha"');
    expect(out).toMatch(/hasRegister":\s*true/);
  }, 60_000);

  it('the dev-server flag alone reopens the raw glob (the gate is the flag, not luck)', async () => {
    const out = await emitted(SHAPE, { 'import.meta.env.DEV': 'true', '__RV_DEV_SERVER__': 'true' });
    expect(out).toContain(MARKER);
  }, 60_000);
});

/**
 * The REAL vite.config.ts (its plugins, its `define`) with the manager's OWN glob declarations, over a synthetic
 * workspace, with NODE_ENV=development in the environment as a delivery shell may export it. The globs are
 * relative to the importing file, so the probe sits at <workspace>/realvirtual-web/src/core/ like the manager.
 */
describe('the real vite.config.ts with an inherited NODE_ENV=development', () => {
  const TS_MARK = 'REAL-CONFIG-TS-MARKER-91ab';
  const TSX_MARK = 'REAL-CONFIG-TSX-MARKER-91ab';
  let work = '';
  let probe = '';

  /** The manager's glob declarations, cut out of the real file, with stubs for what lies outside the cut. */
  function probeSource(): string {
    const manager = readFileSync(join(CORE, 'src/core/rv-model-plugin-manager.ts'), 'utf8');
    const from = manager.indexOf('const privatePluginModuleImporters');
    const namesAt = manager.indexOf('const aggregatorNames');
    const to = manager.indexOf('\n};', namesAt) + 3;
    expect(from, 'privatePluginModuleImporters moved').toBeGreaterThan(-1);
    expect(namesAt, 'aggregatorNames moved').toBeGreaterThan(from);
    return [
      'type ModelPluginModule = unknown;',
      'const pluginModuleImporters: Record<string, () => Promise<ModelPluginModule>> = {};',
      'const debug = (..._args: unknown[]) => {};',
      'function scanPluginExportsIn(source: string) {',
      '  return { hasRegister: /export\\s+function\\s+registerModelPlugins/.test(source), hasUnregister: /export\\s+function\\s+unregisterModelPlugins/.test(source) };',
      '}',
      manager.slice(from, to),
      'export { allImporters, privatePluginSourceImporters, pluginSourceInfoImporters, aggregatorNames };',
    ].join('\n');
  }

  async function realBuild(devServerFlag: string | null): Promise<{ outDir: string; text: string }> {
    const outDir = join(work, `out-${Math.random().toString(36).slice(2)}`);
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      await build({
        root: CORE,
        configFile: join(CORE, 'vite.config.ts'),
        logLevel: 'silent',
        mode: 'production',
        define: { __RV_HAS_PRIVATE__: 'true', ...(devServerFlag ? { __RV_DEV_SERVER__: devServerFlag } : {}) },
        build: {
          outDir, emptyOutDir: true, minify: false, sourcemap: false, write: true, reportCompressedSize: false,
          lib: { entry: probe, formats: ['es'], fileName: () => 'probe.js' },
        },
      });
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous;
    }
    writeFileSync(join(outDir, 'package.json'), '{"type":"module"}');
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
      .flatMap(e => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
    return { outDir, text: walk(outDir).filter(f => /\.(?:js|mjs)$/.test(f)).map(f => readFileSync(f, 'utf8')).join('\n----\n') };
  }

  beforeAll(() => {
    // Inside the checkout (gitignored .cache): the manager's root-absolute glob (`/src/plugins/models/...`) is
    // resolved relative to the importing file, which breaks across drives when the probe lives in the OS temp dir.
    mkdirSync(join(CORE, '.cache'), { recursive: true });
    work = mkdtempSync(join(CORE, '.cache', 'rv-real-config-'));
    const plugins = join(work, 'ws/projects/proj/plugins');
    mkdirSync(plugins, { recursive: true });
    writeFileSync(join(plugins, 'index.ts'), `// ${TS_MARK}
interface ${TYPE_MARKER} { id: number }
export const models = ['Alpha', 'Beta'] as const;
export function registerModelPlugins(viewer: unknown): ${TYPE_MARKER}['id'] { void viewer; return 1; }
export function unregisterModelPlugins(viewer: unknown): void { void viewer; }
`);
    writeFileSync(join(plugins, 'panel.tsx'), `// ${TSX_MARK}
interface ${TYPE_MARKER}Panel { label: string }
export function Panel(props: ${TYPE_MARKER}Panel) { return <div className="x">{props.label}</div>; }
`);
    const core = join(work, 'ws/realvirtual-web/src/core');
    mkdirSync(core, { recursive: true });
    probe = join(core, 'probe.ts');
    writeFileSync(probe, probeSource());
  });
  afterAll(() => { rmSync(work, { recursive: true, force: true }); });

  it('control: with the dev-server flag forced on, the raw glob ships the sources (.ts and .tsx)', async () => {
    const { text } = await realBuild('true');
    expect(text).toContain(TS_MARK);
    expect(text).toContain(TSX_MARK);
  }, 300_000);

  it('the real build ships no marker of either plugin file, and both metadata functions answer', async () => {
    const { outDir, text } = await realBuild(null);
    for (const marker of [TS_MARK, TSX_MARK, TYPE_MARKER]) expect(text, `${marker} shipped`).not.toContain(marker);

    const probeModule = await import(/* @vite-ignore */ `${pathToFileURL(join(outDir, 'probe.js')).href}?t=${Date.now()}`);
    const infoPaths = Object.keys(probeModule.pluginSourceInfoImporters as Record<string, unknown>);
    const indexPath = infoPaths.find(p => p.endsWith('/proj/plugins/index.ts'));
    const panelPath = infoPaths.find(p => p.endsWith('/proj/plugins/panel.tsx'));
    expect(indexPath, `meta glob found nothing: ${infoPaths.join(', ')}`).toBeTruthy();
    expect(panelPath).toBeTruthy();
    expect(await probeModule.pluginSourceInfoImporters[indexPath!]()).toEqual({
      declaredModels: ['Alpha', 'Beta'], hasRegister: true, hasUnregister: true,
    });
    expect(await probeModule.pluginSourceInfoImporters[panelPath!]()).toEqual({
      declaredModels: [], hasRegister: false, hasUnregister: false,
    });
    const namesKey = Object.keys(probeModule.aggregatorNames as Record<string, unknown>).find(p => p.endsWith('/proj/plugins/index.ts'));
    expect(namesKey).toBeTruthy();
    expect(await probeModule.aggregatorNames[namesKey!]()).toEqual(['Alpha', 'Beta']);
    // No raw importer survives.
    expect(Object.keys(probeModule.privatePluginSourceImporters)).toEqual([]);
  }, 300_000);
});

describe('runBuild forces a production bundle without touching the dependency install', () => {
  it('passes NODE_ENV=production to `npm run build` only', () => {
    const work = mkdtempSync(join(tmpdir(), 'rv-node-env-'));
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      const workspaceRoot = join(work, 'workspace');
      mkdirSync(workspaceRoot, { recursive: true });
      writeFileSync(join(workspaceRoot, 'package.json'), '{"name":"staged-fixture","version":"1.0.0"}');
      writeFileSync(join(workspaceRoot, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
      const seen: Array<{ args: string; nodeEnv: string | undefined }> = [];
      const npmRunner = (args: string[], options: { cwd: string; env?: Record<string, string | undefined> }) => {
        seen.push({ args: args.join(' '), nodeEnv: options.env?.NODE_ENV });
        if (args.join(' ') === 'run build') {
          mkdirSync(join(options.cwd, 'dist'), { recursive: true });
          writeFileSync(join(options.cwd, 'dist', 'app.js'), 'built');
        }
      };
      runBuild(workspaceRoot, { npmRunner, sourceRoot: join(work, 'none') });
      const build = seen.find(s => s.args === 'run build');
      expect(build?.nodeEnv).toBe('production');
      for (const step of seen.filter(s => s.args !== 'run build')) {
        expect(step.nodeEnv, `${step.args} must keep the inherited value (production would skip devDependencies)`).toBe('development');
      }
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous;
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('assertNoPublishableSource refuses embedded module source', () => {
  const withDist = (files: Record<string, string>, fn: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'rv-embedded-ts-'));
    try {
      mkdirSync(join(dir, 'assets'));
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, 'assets', name), text);
      fn(dir);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const asString = (source: string) => `export default ${JSON.stringify(source)};`;
  const refused = (source: string) => withDist({ 'p-b2.js': asString(source) }, dir => expect(() => assertNoPublishableSource(dir)).toThrow(/Refusing/));

  it('a full plugin as an escaped string literal is refused, also in a lazy chunk', () => {
    withDist({ 'index-a1.js': 'console.log(1);', 'p-b2.js': asString(`// header\n${'import { a } from "./a";\n'.repeat(4)}export function registerModelPlugins(v) {}\nexport function unregisterModelPlugins(v) {}\n${'const x = 1;\n'.repeat(4)}`) },
      dir => expect(() => assertNoPublishableSource(dir)).toThrow(/Refusing/));
  });

  it('a private-alias import inside a string literal is refused', () => {
    refused(`// header\nimport { X } from '@rv-private/x';\n${'const y = 2;\n'.repeat(10)}`);
  });

  it('a short plugin (three lines) is refused', () => {
    refused('// header\nexport function registerModelPlugins(v) {}\nexport function unregisterModelPlugins(v) {}');
  });

  it('a helper without the register export is refused', () => {
    refused(`/* header */\nimport { a } from './a';\nexport function helper(v: unknown): void { void v; }\n`);
    refused('/* header */\nconst k = 1;\nexport const helper = (v) => v;\n');
  });

  it('an indented export is refused', () => {
    refused('// header\nnamespace N {\n  export function registerModelPlugins() {}\n}\nconst z = 1;');
    refused('// header\nconst a = 1;\n\texport const b = 2;\nconst c = 3;');
  });

  it('a destructured export, a specifier export and a default export are refused', () => {
    refused('// header\nconst impl = {};\nexport const { registerModelPlugins, unregisterModelPlugins } = impl;\n');
    refused('// header\nfunction r() {}\nexport { r as registerModelPlugins };\nconst z = 1;');
    refused('// header\nconst z = 1;\nexport default z;\n');
  });

  it('a TSX plugin is refused', () => {
    refused('// header\nimport React from "react";\nexport function Panel() { return <div/>; }\n');
  });

  it('compiled plugin code, a lone mention and declaration files are accepted', () => {
    withDist({
      'compiled.js': 'export function registerModelPlugins(v){return v}\nexport function unregisterModelPlugins(v){return v}\n',
      'mention.js': 'const label = "registerModelPlugins";',
      'lib.js': `const lib = ${JSON.stringify(`declare module "x";\nimport type { A } from "a";\n${'interface I {}\n'.repeat(20)}\nexport declare const a: A;\nexport interface J {}\nexport type K = string;\n`)};`,
      'one-line.js': `const label = ${JSON.stringify('export function x() {}')};`,
    }, dir => expect(() => assertNoPublishableSource(dir)).not.toThrow());
  });

  it('the heuristic needs a module statement at a line start AND further newlines around it', () => {
    expect(hasEmbeddedTypeScriptSource('"a\\nexport function registerModelPlugins() {}"')).toBe(false);
    expect(hasEmbeddedTypeScriptSource('"a b export function x() {}\\n\\n"')).toBe(false);
    expect(hasEmbeddedTypeScriptSource(`"${'x\\n'.repeat(3)}export function registerModelPlugins() {}"`)).toBe(true);
  });

  const BUILT = [
    resolve(CORE, 'dist'),
    resolve(CORE, 'dist-embed'),
    resolve(CORE, 'dist-embed-pro'),
  ].filter(existsSync);
  it.skipIf(BUILT.length === 0)('does not flag a normal build or the embed output of this checkout', () => {
    for (const dir of BUILT) expect(() => assertNoPublishableSource(dir), dir).not.toThrow();
  }, 120_000);
});
