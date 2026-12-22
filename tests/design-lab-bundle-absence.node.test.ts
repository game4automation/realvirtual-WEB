// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2700 — artefact guard of the design lab (review R1/9: bundle-eager-imports
 * does not see lazy chunks, so this looks at every emitted chunk).
 *
 * The four `ui.preview.*` descriptors are open and belong in every build
 * (contract-tier-boundary 6, D3); the preview IMPLEMENTATION (store, patch
 * injection, command bodies, dev-menu section, variant files, registration)
 * never does. Built like dev-toolbar-bundle-absence.node.test.ts: a minimal
 * probe entry through Vite's build API with the production define
 * (`__RV_SERVE_INFO__` = `null`), once as community and once as internal
 * (`__RV_INTERNAL__` = `true`, `RV_INTERNAL=1` without serve).
 *
 * Since P2 the internal probe also imports the private design-lab adapter
 * (`features/design-lab.register.ts`, as the internal index does): without the
 * dev server its whole registration branch must be gone, together with the
 * lazy body, the variant files and the dev-menu section.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'vite';

const ROOT = resolve(__dirname, '..');
const PRIVATE = resolve(ROOT, '../realvirtual-WebViewer-Private~');
const src = (p: string) => resolve(ROOT, 'src', p).replace(/\\/g, '/');
const PROBE_ID = 'virtual:rv-design-lab-probe';
const PROBE_RESOLVED = '\0virtual:rv-design-lab-probe';
const PROBE = `
export { ensureUiPreviewCommandsRegistered, createUiPreviewCommandDescriptors } from '${src('core/hmi/ui-preview-command-descriptors.ts')}';
`;
const ADAPTER = resolve(PRIVATE, 'src/features/design-lab.register.ts').replace(/\\/g, '/');
const PROBE_INTERNAL = `${PROBE}
export { register as registerDesignLab } from '${ADAPTER}';
`;

/** The open descriptors: must be in every build. */
const REQUIRED = ['ui.preview.apply', 'ui.preview.toggle', 'ui.preview.clear', 'ui.preview.list', 'Design preview is available on the dev server only.'];
/** Markers only the internal implementation carries. */
const FORBIDDEN = [
  'loadDesignLab',
  'data-rv-preview',
  'design-lab/variants',
  'plugins/design-lab',
  'features/design-lab',
  'registerDevMenuSection',
  'DevMenuSectionsHost',
  'design-preview',
  'DesignPreviewSection',
  'DesignHandbookSection',
  'rv.design-lab.state',
  'isDesignLabActive',
  'design-handbook',
  'data-handbook-block',
  'DesignPreviewStore',
  'rv-design-preview',
  'Hold before/after',
  '--rv-fs-label": "12px',
];

const builds: Record<string, string> = {};
const dirs: string[] = [];

async function buildProbe(name: string, internal: boolean, probe: string = PROBE, serve = false): Promise<string> {
  const outDir = mkdtempSync(join(tmpdir(), `rv-design-lab-${name}-`));
  dirs.push(outDir);
  await build({
    root: ROOT,
    configFile: false,
    logLevel: 'silent',
    publicDir: false,
    resolve: {
      alias: {
        '@rv': resolve(ROOT, 'src'),
        // Internal builds resolve @rv-private on the real private tree (review W4), community on the stubs.
        '@rv-private': internal && existsSync(PRIVATE) ? resolve(PRIVATE, 'src') : resolve(ROOT, 'src/private-stubs'),
        '@rv-projects': resolve(ROOT, 'src/private-stubs/projects'),
      },
    },
    define: {
      __RV_SERVE_INFO__: serve ? '{"host":"probe","root":"/probe","branch":"probe"}' : 'null',
      __RV_HAS_PRIVATE__: internal ? 'true' : 'false',
      __RV_INTERNAL__: internal ? 'true' : 'false',
    },
    plugins: [{
      name: 'rv-design-lab-probe',
      resolveId: (id: string) => (id === PROBE_ID ? PROBE_RESOLVED : null),
      load: (id: string) => (id === PROBE_RESOLVED ? probe : null),
    }],
    worker: { format: 'es' },
    build: {
      outDir,
      emptyOutDir: true,
      minify: false,
      write: true,
      copyPublicDir: false,
      reportCompressedSize: false,
      rollupOptions: {
        input: { probe: PROBE_ID },
        preserveEntrySignatures: 'strict',
        external: (id: string) => /[\\/]realvirtual-web-pro[\\/]/.test(id)
          || (!id.startsWith('\0') && !id.startsWith('virtual:') && !id.startsWith('.') && !id.startsWith('/')
            && !/^[A-Za-z]:[\\/]/.test(id) && !id.startsWith('@rv')),
      },
    },
  });
  let text = '';
  for (const file of readdirSync(outDir, { recursive: true }) as string[]) {
    if (file.endsWith('.js')) text += readFileSync(join(outDir, file), 'utf8');
  }
  return text;
}

beforeAll(async () => {
  builds.community = await buildProbe('community', false);
  builds.internal = await buildProbe('internal', true, existsSync(ADAPTER) ? PROBE_INTERNAL : PROBE);
  // Sensitivity (review W4): the same internal probe WITH a serve info must reach the private
  // implementation through the descriptors' gated import - so the guard would see it.
  if (existsSync(PRIVATE)) builds.internalServe = await buildProbe('internal-serve', true, PROBE, true);
}, 600_000);

afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe('design lab artefacts (plan-2700)', () => {
  for (const name of ['community', 'internal'] as const) {
    it(`${name}: all chunks carry the four open descriptors`, () => {
      expect(builds[name].length).toBeGreaterThan(0);
      for (const marker of REQUIRED) expect(builds[name], marker).toContain(marker);
    });
    it.each(FORBIDDEN)(`${name}: no chunk carries %s`, (marker) => {
      expect(builds[name]).not.toContain(marker);
    });
  }

  it('sensitivity: with a serve info the descriptors reach the real private implementation', () => {
    if (!existsSync(PRIVATE)) return;
    expect(builds.internalServe).toContain('isDesignLabActive');
    expect(builds.internalServe).toContain('rv.design-lab.state');
  });

  it('the internal probe really reached the adapter (sensitivity)', () => {
    if (!existsSync(ADAPTER)) return;
    expect(builds.internal).toContain('registerDesignLab');
  });

  it('the design lab is internal and registered only through the internal index', () => {
    if (!existsSync(PRIVATE)) return;
    const manifest = JSON.parse(readFileSync(resolve(PRIVATE, 'tier-manifest.json'), 'utf8')) as { rules: { path: string; tier: string }[] };
    for (const p of ['src/features/design-lab.register.ts', 'src/plugins/design-lab/**', 'scripts/design-lab/**', 'design-lab/**']) {
      expect(manifest.rules.find((r) => r.path === p)?.tier, p).toBe('internal');
    }
    expect(readFileSync(resolve(PRIVATE, 'src/internal-plugins.generated.ts'), 'utf8').match(/design-lab\.register/g)).toHaveLength(1);
    expect(readFileSync(resolve(PRIVATE, 'src/private-plugins.generated.ts'), 'utf8')).not.toContain('design-lab');
    expect(readFileSync(resolve(PRIVATE, 'src/private-plugins.ts'), 'utf8')).not.toContain('design-lab');
    // The adapter keeps its whole body behind the dev-server gate.
    expect(readFileSync(ADAPTER, 'utf8')).toContain('if (RV_SERVE_INFO !== null) {');
  });

  it('the descriptor module imports nothing of the dev menu or the private tree', () => {
    const text = readFileSync(resolve(ROOT, 'src/core/hmi/ui-preview-command-descriptors.ts'), 'utf8');
    const imports = [...text.matchAll(/^import[^;]*from '([^']+)'/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual(['../rv-serve-info', './rv-command-registry']);
  });
});
