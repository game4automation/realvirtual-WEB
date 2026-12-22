// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-652 §9.11 — stubs, manifest and the editor's leaf modules stay consistent (static).
 *
 * Phase 2 scope (Editor): the `asset-editor` stub has no value import from the editor
 * body, its activation equals the manifest's, and every editor module that STARTUP code
 * imports statically (public `@rv-private/plugins/asset-editor/<leaf>` imports, the
 * step-import and kinematic-mechanism adapters) is a leaf: it imports no other editor
 * module. A leaf that grew such an import would drag the editor body back into the
 * startup chunks without any build failing.
 *
 * Needs the private sibling (listed in private-dependent-tests.json).
 */

import { MAIN_BOOT_SOURCE_FILES } from './helpers/main-boot-sources';
import { describe, it, expect, vi } from 'vitest';
import { defineParametricQuickEditFeature, PARAMETRIC_QUICK_EDIT_FEATURE, PARAMETRIC_PANEL } from '../src/features/parametric-quick-edit.register';
import type { FeatureDefinition } from '../src/core/rv-feature-loader';
import type { RVViewer } from '../src/core/rv-viewer';
import { panelOpeners } from '../src/core/hmi/panel-registry';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { defineWebLinkFeature, WEB_LINK_FEATURE } from '../src/features/web-link.register';
import { defineWebSoundEventFeature, WEB_SOUND_EVENT_FEATURE } from '../src/features/web-sound-event.register';
import { defineSimulationResetFeature, SIMULATION_RESET_FEATURE } from '../src/features/simulation-reset.register';
import { defineTransparencyFeature, TRANSPARENCY_FEATURE } from '../src/features/transparency.register';
import { defineMUDataFeature, MU_DATA_FEATURE } from '../src/features/mu-data.register';
import { defineLoadStackFeature, LOAD_STACK_FEATURE } from '../src/features/load-stack.register';
import { defineExternalAxisFeature, EXTERNAL_AXIS_FEATURE } from '../src/features/external-axis.register';
import { defineDataFeatures } from '../src/features/data-features.register';
import { VIEWER_SOURCE_FILES } from './helpers/viewer-source-files';
import { eagerGraphPaths } from './helpers/static-import-graph';
import { STARTUP_GRAPH_TIMEOUT_MS } from './helpers/startup-graph-timeout';
import { CORE_INDEX_FILE, parseCoreIndex } from '../scripts/lib/feature-index.mjs';
import { assertHostCallsCoreIndex } from './helpers/feature-host-sequence';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PRIVATE = resolve(ROOT, '..', 'realvirtual-WebViewer-Private~');
/** The generated core feature index (plan-2674): `{ binding, origin }` in declaration order. */
const coreIndex = () => parseCoreIndex(readFileSync(resolve(ROOT, CORE_INDEX_FILE), 'utf8'));
const coreEntry = (binding: string) => coreIndex().find((e) => e.binding === binding);
const EDITOR = resolve(PRIVATE, 'src/plugins/asset-editor');
const panelBody = vi.hoisted(() => ({ setOpen: vi.fn() }));
vi.mock('../src/features/parametric-quick-edit.body', () => ({ setParametricPanelOpen: panelBody.setOpen }));

describe('viewer feature registration wiring', () => {
  // plan-2674 F7, plan-2703 (D6 = C): the host calls the generated index once, without a hand list beside it.
  it('declares every core index entry exactly once and the viewer calls withCoreFeatures once', () => {
    const registrations = readFileSync(resolve(ROOT, 'src/core/rv-viewer-features.ts'), 'utf8');
    const viewer = readFileSync(resolve(ROOT, 'src/core/rv-viewer.ts'), 'utf8');
    expect(viewer).toContain("import { withCoreFeatures } from './rv-viewer-features'");
    expect([...viewer.matchAll(/\bwithCoreFeatures\s*\(/g)]).toHaveLength(1);
    const bindings = coreIndex().map((e) => e.binding);
    expect(bindings.length).toBeGreaterThan(0);
    expect(new Set(bindings).size).toBe(bindings.length);
    expect(() => assertHostCallsCoreIndex(registrations)).not.toThrow();
  });
});

it('defines storage in the shared data-feature group while its remover stays on demand (2475)', () => {
  const features = new FeatureLoader(null);
  defineDataFeatures(features);
  expect(features.statuses()).toMatchObject([
    { id: 'signal-connector', state: 'declared' },
    { id: 'conveyor', state: 'declared', activation: ['component:Conveyor'] },
    { id: 'turntable', state: 'declared', activation: ['component:Turntable'] },
    { id: 'chain-transfer', state: 'declared', activation: ['component:ChainTransferUnit'] },
    { id: 'overhead-conveyor', state: 'declared', activation: ['component:OverheadConveyor'] },
    { id: 'library-component-diagnose', state: 'declared', activation: ['scene:ready'] },
    { id: 'integrated-reference', state: 'declared', origin: 'core', activation: ['component:IntegratedReference'] },
    { id: 'storage', state: 'declared', origin: 'core',
      activation: ['component:StorageLocations', 'component:StorageLocation', 'component:StorageTransfer'] },
  ]);
  expect([...features.pendingAuthorableComponentTypes()]).toEqual(expect.arrayContaining([
    'SignalConnector', 'StorageLocations', 'StorageLocation', 'StorageTransfer',
  ]));
  expect([...features.pendingAuthorableComponentTypes()]).not.toContain('IntegratedReference');
  const stub = readFileSync(resolve(ROOT, 'src/features/data-features.register.ts'), 'utf8');
  expect(stub).toContain("load: () => import('./storage.body')");
  expect(valueImports(stub)).toEqual([]);
  for (const body of ['conveyor', 'turntable', 'chain-transfer', 'overhead-conveyor', 'library-component-diagnose']) {
    expect(stub).toContain(`load: () => import('./${body}.body')`);
  }
  // engine-owned, plan-2667 D9 alpha: no Source/Sink feature definitions.
  for (const type of ['Source', 'Sink']) {
    expect(features.pendingFeatureForComponentType(type)).toBeNull();
    expect(features.statuses().some(row => row.id === type.toLowerCase())).toBe(false);
    expect(stub).not.toContain(`load: () => import('./${type.toLowerCase()}.body')`);
  }
  expect(coreEntry('defineDataFeatures'), 'the core host declares it through the generated index (plan-2703)').toBeTruthy();
  expect(existsSync(resolve(ROOT, 'src/features/storage.register.ts'))).toBe(false);
  for (const entry of ['src/main.ts', ...VIEWER_SOURCE_FILES, 'src/embed/index.ts', 'src/core/behaviors.ts']) {
    expect(eagerGraphPaths(resolve(ROOT, entry)).filter(path =>
      /storage\.body\.ts|behavior-generated-signals\.ts/.test(path),
    ), entry).toEqual([]);
  }
  expect(eagerGraphPaths(resolve(ROOT, 'src/features/storage.body.ts')).some(path =>
    path.endsWith('/core/behavior-generated-signals.ts'),
  )).toBe(true);
}, STARTUP_GRAPH_TIMEOUT_MS);

describe('external axis stays on demand (plan-2397 9.6c)', () => {
  it('declares only its component trigger and keeps the runtime and MCP extensions outside startup', () => {
    const features = new FeatureLoader(null);
    defineExternalAxisFeature(features);
    expect(features.statuses()).toMatchObject([{
      id: EXTERNAL_AXIS_FEATURE, origin: 'core', state: 'declared', activation: ['component:ExternalAxis'],
    }]);
    const stub = readFileSync(resolve(ROOT, 'src/features/external-axis.register.ts'), 'utf8');
    expect(valueImports(stub)).toEqual([]);
    expect(stub).toContain("load: () => import('./external-axis.body')");
    expect(coreEntry('defineExternalAxisFeature')).toMatchObject({ origin: null });
    for (const entry of [...MAIN_BOOT_SOURCE_FILES, ...VIEWER_SOURCE_FILES, 'src/embed/index.ts']) {
      const graph = eagerGraphPaths(resolve(ROOT, entry));
      for (const suffix of ['/features/external-axis.body.ts', '/engine/rv-external-axis.ts',
        '/engine/rv-external-axis-registry.ts', '/engine/rv-external-axis-frame.ts',
        '/mcp-bridge/rv-mcp-robot-tools.ts', '/mcp-bridge/rv-mcp-robot-run.ts', '/mcp-bridge/rv-mcp-robot-external.ts',
        '/hmi/robot-point-external.ts', '/hmi/robot-point-command-tools.ts', '/hmi/robot-point-pose.ts']) {
        expect(graph.some(path => path.endsWith(suffix)), `${entry} eagerly imports ${suffix}`).toBe(false);
      }
    }
  }, STARTUP_GRAPH_TIMEOUT_MS);
});

describe('core Transparency feature declaration (plan-2447)', () => {
  it('declares its component trigger without loading the body and presents its community edition', () => {
    const features = new FeatureLoader(null);
    defineTransparencyFeature(features);
    expect(features.statuses()).toMatchObject([{
      id: TRANSPARENCY_FEATURE, origin: 'core', activation: ['component:Transparency'], state: 'declared',
    }]);
    const stub = readFileSync(resolve(ROOT, 'src/features/transparency.register.ts'), 'utf8');
    expect(valueImports(stub)).toEqual([]);
    expect(stub).toContain("load: () => import('./transparency.body')");
    expect(coreEntry('defineTransparencyFeature')).toMatchObject({ origin: null });
    const embed = readFileSync(resolve(ROOT, 'src/core/engine/rv-lazy-core-components.ts'), 'utf8');
    expect(embed).toContain("Transparency: () => import('./rv-transparency')");
    const catalog = JSON.parse(readFileSync(resolve(ROOT, 'features.catalog.json'), 'utf8'));
    expect(catalog.rows.find((row: { id: string }) => row.id === TRANSPARENCY_FEATURE)).toMatchObject({ edition: 'community' });
    for (const entry of [...MAIN_BOOT_SOURCE_FILES, ...VIEWER_SOURCE_FILES, 'src/embed/rv-embed-viewer.ts']) {
      const graph = eagerGraphPaths(resolve(ROOT, entry));
      expect(graph.filter(f => /transparency\.body\.ts|rv-transparency(?:-manager)?\.ts|rv-material-base\.ts/.test(f))).toEqual([]);
    }
  }, STARTUP_GRAPH_TIMEOUT_MS);
});

describe('public parametric quick-edit manifest', () => {
  it('declares the component activation with a lazy body and no startup or mode activation', () => {
    const definitions: FeatureDefinition[] = [];
    defineParametricQuickEditFeature({ define: (def: FeatureDefinition) => definitions.push(def) } as unknown as FeatureLoader);
    expect(definitions).toHaveLength(1);
    expect(definitions[0].id).toBe(PARAMETRIC_QUICK_EDIT_FEATURE);
    expect(definitions[0].activation).toEqual(['component:ParametricComponent', 'command:ui.panel.open']);
    const stub = readFileSync(resolve(ROOT, 'src/features/parametric-quick-edit.register.ts'), 'utf8');
    expect(valueImports(stub)).toEqual(['../core/hmi/panel-registry']);
    expect(stub).toContain("load: () => import('./parametric-quick-edit.body')");
    expect(coreEntry('defineParametricQuickEditFeature')).toMatchObject({ origin: null });
  });
  it('panel commands ensure the feature before forwarding the occurrence address to its lazy body', async () => {
    const ensure = vi.fn().mockResolvedValue(undefined);
    const ctx = { viewer: { features: { ensure } } } as unknown as CommandContext;
    defineParametricQuickEditFeature({ define: () => {} } as unknown as FeatureLoader);
    try {
      panelBody.setOpen.mockReset().mockReturnValue('The family address does not resolve');
      expect(await panelOpeners.get(PARAMETRIC_PANEL)!.setOpen(true, 'occurrence#family', ctx)).toBe('The family address does not resolve');
      expect(ensure).toHaveBeenCalledExactlyOnceWith(PARAMETRIC_QUICK_EDIT_FEATURE, 'command:ui.panel.open');
      expect(panelBody.setOpen).toHaveBeenCalledExactlyOnceWith(true, 'occurrence#family', ctx);
    } finally { panelOpeners.delete(PARAMETRIC_PANEL); }
  });
  it('the hover menu and window reuse standard controls without a persistence or picking bypass', () => {
    for (const file of ['HoverMenuLayer.tsx', 'ParametricWindow.tsx', 'ParametricWindowsHost.tsx']) {
      const source = readFileSync(resolve(ROOT, 'src/core/hmi', file), 'utf8');
      expect(source).not.toMatch(/<input\b|<Slider\b|persistFieldOp|updateOverlayField|Raycaster|\.raycast\(/);
    }
    const content = readFileSync(resolve(ROOT, 'src/core/hmi/ParametricWindow.tsx'), 'utf8');
    expect(content).toContain('<FloatingPanel');
    expect(content).toContain('<ParametricValuesEditor');
    const registration = readFileSync(resolve(ROOT, 'src/core/hmi/register-hover-menu.tsx'), 'utf8');
    expect(registration).toContain("lazy(() => import('./HoverMenuLayer'))");
    const host = readFileSync(resolve(ROOT, 'src/core/hmi/ParametricWindowsHost.tsx'), 'utf8');
    expect(host).toContain("lazy(() => import('./ParametricWindow'))");
  });
  it('refuses a document switch while the window feature is loading', async () => {
    const viewer = { currentModelRoot: {}, features: { ensure: async () => { viewer.currentModelRoot = {}; } } };
    const ctx = { viewer } as unknown as CommandContext;
    defineParametricQuickEditFeature({ define: () => {} } as unknown as FeatureLoader);
    panelBody.setOpen.mockClear();
    try {
      expect(await panelOpeners.get(PARAMETRIC_PANEL)!.setOpen(true, '#family', ctx)).toBe('The document changed while opening the panel');
      expect(panelBody.setOpen).not.toHaveBeenCalled();
    } finally { panelOpeners.delete(PARAMETRIC_PANEL); }
  });
});

describe('community WebSoundEvent feature declaration (plan-2283)', () => {
  it('declares its component trigger without loading the body', () => {
    const features = new FeatureLoader(null);
    defineWebSoundEventFeature(features);
    expect(features.statuses()).toMatchObject([{
      id: WEB_SOUND_EVENT_FEATURE, origin: 'community',
      activation: ['component:WebSoundEvent'], state: 'declared',
    }]);
    const catalog = JSON.parse(readFileSync(resolve(ROOT, 'features.catalog.json'), 'utf8'));
    expect(catalog.rows.find((r: { id: string }) => r.id === WEB_SOUND_EVENT_FEATURE))
      .toMatchObject({ edition: 'community' });
  });

  it('uses only a dynamic body import, and withCoreFeatures supplies core origin', () => {
    const stub = readFileSync(resolve(ROOT, 'src/features/web-sound-event.register.ts'), 'utf8');
    expect(valueImports(stub)).toEqual([]);
    expect(stub).toMatch(/load:\s*\(\)\s*=>\s*import\('\.\/web-sound-event\.body'\)/);
    expect(existsSync(resolve(ROOT, 'src/features/web-sound-event.body.ts'))).toBe(true);
    expect(coreEntry('defineWebSoundEventFeature')).toMatchObject({ origin: 'core' });
    for (const entry of [...MAIN_BOOT_SOURCE_FILES, ...VIEWER_SOURCE_FILES]) {
      const graph = eagerGraphPaths(resolve(ROOT, entry));
      expect(graph.filter(f => /web-sound-event\.(?:body|ts)/.test(f))).toEqual([]);
    }
  }, STARTUP_GRAPH_TIMEOUT_MS);

  it('keeps audio out of the body and declares the embed core loader', () => {
    const graph = eagerGraphPaths(resolve(ROOT, 'src/features/web-sound-event.body.ts'));
    expect(graph.filter(f => f.includes('/core/audio/'))).toEqual([]);
    const embedCore = readFileSync(resolve(ROOT, 'src/core/engine/rv-lazy-core-components.ts'), 'utf8');
    expect(embedCore).toContain("WebSoundEvent: () => import('./rv-web-sound-event')");
    const embed = readFileSync(resolve(ROOT, 'src/embed/rv-embed-viewer.ts'), 'utf8');
    // plan-2456: the extensible embed loader must retain lazy core components.
    expect(embed).toContain('features: embedComponentFeatures');
    const extensions = readFileSync(resolve(ROOT, 'src/embed/rv-embed-extensions.ts'), 'utf8');
    expect(extensions).toContain('...lazyCoreComponentFeatures.pendingComponentTriggerTypes()');
    expect(extensions).toContain('await lazyCoreComponentFeatures.ensureForComponentTypes(requested)');
  }, STARTUP_GRAPH_TIMEOUT_MS);
});

describe('community WebLink feature declaration (plan-2455)', () => {
  it('declares its component trigger without loading the body', () => {
    const features = new FeatureLoader(null);
    defineWebLinkFeature(features);
    expect(features.statuses()).toMatchObject([{
      id: WEB_LINK_FEATURE, origin: 'community',
      activation: ['component:WebLink'], state: 'declared',
    }]);
  });

  it('uses only a dynamic body import, and withCoreFeatures supplies core origin', () => {
    const stub = readFileSync(resolve(ROOT, 'src/features/web-link.register.ts'), 'utf8');
    expect(valueImports(stub)).toEqual([]);
    expect(stub).toMatch(/load:\s*\(\)\s*=>\s*import\('\.\/web-link\.body'\)/);
    expect(existsSync(resolve(ROOT, 'src/features/web-link.body.ts'))).toBe(true);
    expect(coreEntry('defineWebLinkFeature')).toMatchObject({ origin: 'core' });
    for (const entry of [...MAIN_BOOT_SOURCE_FILES, ...VIEWER_SOURCE_FILES]) {
      const graph = eagerGraphPaths(resolve(ROOT, entry));
      expect(graph.filter(f => /web-link\.(?:body|ts)/.test(f))).toEqual([]);
    }
  }, STARTUP_GRAPH_TIMEOUT_MS);

  it('loads the component through the feature body and declares the embed core loader', () => {
    const graph = eagerGraphPaths(resolve(ROOT, 'src/features/web-link.body.ts'));
    expect(graph.some(f => f.endsWith('/core/engine/rv-web-link.ts'))).toBe(true);
    const embedCore = readFileSync(resolve(ROOT, 'src/core/engine/rv-lazy-core-components.ts'), 'utf8');
    expect(embedCore).toContain("WebLink: () => import('./rv-web-link')");
    const embed = readFileSync(resolve(ROOT, 'src/embed/rv-embed-viewer.ts'), 'utf8');
    expect(embed).toContain('features: embedComponentFeatures');
    const extensions = readFileSync(resolve(ROOT, 'src/embed/rv-embed-extensions.ts'), 'utf8');
    expect(extensions).toContain('...lazyCoreComponentFeatures.pendingComponentTriggerTypes()');
    expect(extensions).toContain('await lazyCoreComponentFeatures.ensureForComponentTypes(requested)');
  }, STARTUP_GRAPH_TIMEOUT_MS);
});

describe('core SimulationReset feature declaration (plan-2319)', () => {
  it('declares its component trigger with core origin without loading the body', () => {
    const features = new FeatureLoader(null);
    defineSimulationResetFeature(features);
    expect(features.statuses()).toMatchObject([{
      id: SIMULATION_RESET_FEATURE, origin: 'core',
      activation: ['component:SimulationReset'], state: 'declared',
    }]);
    const catalog = JSON.parse(readFileSync(resolve(ROOT, 'features.catalog.json'), 'utf8'));
    expect(catalog.rows.find((r: { id: string }) => r.id === SIMULATION_RESET_FEATURE))
      .toMatchObject({ edition: 'community' });
  });

  it('uses only a dynamic body import; neither the marker nor the runtime is in the startup graph', () => {
    const stub = readFileSync(resolve(ROOT, 'src/features/simulation-reset.register.ts'), 'utf8');
    expect(valueImports(stub)).toEqual([]);
    expect(stub).toMatch(/load:\s*\(\)\s*=>\s*import\('\.\/simulation-reset\.body'\)/);
    expect(coreEntry('defineSimulationResetFeature')).toMatchObject({ origin: null });
    for (const entry of [...MAIN_BOOT_SOURCE_FILES, ...VIEWER_SOURCE_FILES]) {
      const graph = eagerGraphPaths(resolve(ROOT, entry));
      expect(graph.filter(f => /simulation-reset(?:\.body|-runtime)\.ts|rv-simulation-reset\.ts/.test(f))).toEqual([]);
    }
    const embedCore = readFileSync(resolve(ROOT, 'src/core/engine/rv-lazy-core-components.ts'), 'utf8');
    expect(embedCore).toContain("SimulationReset: () => import('./rv-simulation-reset')");
  }, STARTUP_GRAPH_TIMEOUT_MS);
});

describe('core MU data feature declaration (plan-2328)', () => {
  it('declares all component/command entry points behind a dynamic body import', () => {
    const features = new FeatureLoader(null);
    defineMUDataFeature(features);
    expect(features.statuses()).toMatchObject([{
      id: MU_DATA_FEATURE, origin: 'core', state: 'declared',
      activation: ['component:MUData', 'component:MUDataWriter', 'component:BarcodeReader', 'command:mu.data', 'command:mu.data.set', 'command:mu.data.find'],
    }]);
    const stub = readFileSync(resolve(ROOT, 'src/features/mu-data.register.ts'), 'utf8');
    expect(valueImports(stub)).toEqual([]);
    expect(stub).toContain("load: () => import('./mu-data.body')");
    expect(coreEntry('defineMUDataFeature')).toMatchObject({ origin: null });
    for (const entry of [...MAIN_BOOT_SOURCE_FILES, ...VIEWER_SOURCE_FILES, 'src/embed/rv-embed-viewer.ts']) {
      const graph = eagerGraphPaths(resolve(ROOT, entry));
      expect(graph.filter(f => /mu-data\.body\.ts|rv-mu-data\.ts/.test(f))).toEqual([]);
    }
  }, STARTUP_GRAPH_TIMEOUT_MS);
});

describe('core LoadStack feature declaration (plan-2477)', () => {
  it('declares authoring and component activation behind a body import', () => {
    const features = new FeatureLoader(null);
    defineLoadStackFeature(features);
    expect(features.statuses()).toMatchObject([{
      id: LOAD_STACK_FEATURE, origin: 'core', state: 'declared', activation: ['component:LoadStack'],
    }]);
    expect([...features.pendingAuthorableComponentTypes()]).toEqual(['LoadStack']);
    const stub = readFileSync(resolve(ROOT, 'src/features/load-stack.register.ts'), 'utf8');
    expect(valueImports(stub)).toEqual([]);
    expect(stub).toContain("load: () => import('./load-stack.body')");
    expect(coreEntry('defineLoadStackFeature')).toMatchObject({ origin: null });
  });
});

/** Value (non-type) import specifiers of a TS source. */
function valueImports(text: string): string[] {
  const out: string[] = [];
  const re = /^\s*(import|export)\s+(?!type\b)([^;]*?)\s+from\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]/gm;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const clause = m[2] ?? '';
    if (m[1] === 'export' && !/[{*]/.test(clause)) continue;
    // `import { type A, type B } from` is type-only too.
    if (/^\{[^}]*\}$/.test(clause.trim()) && clause.replace(/[{}\s]/g, '').split(',').filter(Boolean).every((s) => s.startsWith('type'))) continue;
    out.push(m[3] ?? m[4]);
  }
  return out;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(?:ts|tsx)$/.test(entry.name)) out.push(path);
  }
  return out;
}

const resolvesIntoEditor = (fromFile: string, spec: string): boolean => {
  if (spec.startsWith('@rv-private/plugins/asset-editor')) return true;
  if (!spec.startsWith('.')) return false;
  const target = resolve(dirname(fromFile), spec).replace(/\\/g, '/');
  return target.startsWith(EDITOR.replace(/\\/g, '/'));
};

describe.skipIf(!existsSync(PRIVATE))('feature manifest consistency (plan-652 §9.11)', () => {
  const manifest = JSON.parse(readFileSync(resolve(PRIVATE, 'tier-manifest.json'), 'utf8'));
  const registrations = (manifest.registrations ?? manifest) as Record<string, { adapter?: string; activation?: string[] }>;
  const find = (id: string) => {
    for (const block of Object.values(manifest) as unknown[]) {
      if (block && typeof block === 'object' && id in (block as object)) return (block as Record<string, { activation?: string[] }>)[id];
    }
    return registrations[id];
  };

  it('asset-editor is declared on demand in the manifest', () => {
    expect(find('asset-editor')?.activation).toEqual(['mode:editor']);
  });

  it('PLC triggers match the lazy stub and no PLC implementation is reachable from that stub', () => {
    const expected = ['component:PLCProgram', 'component:PLCLibrary', 'component:PLCTest', 'component:MotionGroup', 'component:MotionAxis', 'component:MotionTarget', 'component:MotionFrame', 'mode:editor', 'command:motion.group.targets', 'command:motion.group.checkTargets',
      'command:motion.path.check',
      'command:motion.connectFollower',
      'command:ik.target.setPlcName',
      'command:ik.target.stUsages',
      'command:ik.path.generateSt',
      'command:c4.generate', 'command:c4.build', 'command:c4.load', 'command:c4.status',
      'command:plc.program.export', 'command:plc.ensureProgram'];
    expect(find('plc')?.activation).toEqual(expected);
    const path = resolve(PRIVATE, 'src/features/plc.register.ts');
    const stub = readFileSync(path, 'utf8');
    const activation = /const PLC_ACTIVATION = \[([^\]]*)\]/.exec(stub)?.[1]
      .split(',').map(s => s.trim().replace(/^'|'$/g, '')).filter(Boolean);
    expect(activation).toEqual(expected);
    expect(valueImports(stub)).toEqual([]);
    expect(stub).toMatch(/internalLoad\?:\s*\(\)\s*=>\s*Promise<FeatureBody>/);
    expect(stub).toMatch(/activation:\s*\[\.\.\.PLC_ACTIVATION\],\s*load:\s*internalLoad\s*\?\?\s*\(\(\)\s*=>\s*import\('\.\/plc\.body'\)\),/);
    expect(stub).not.toContain('plc.internal-body');
    // plan-2674: the gated loader is generated from the manifest field internalBody.
    const aggregate = readFileSync(resolve(PRIVATE, 'src/private-plugins.generated.ts'), 'utf8');
    expect(aggregate).toMatch(/adapter\.register\(target,\s*__RV_INTERNAL__\s*\?\s*\(\)\s*=>\s*import\('\.\/features\/plc\.internal-body'\)\s*:\s*undefined\)/);
    expect(find('plc')).toMatchObject({ internalBody: './features/plc.internal-body' });
    expect(manifest.rules).toContainEqual({ path: 'src/features/plc.internal-body.ts', tier: 'internal' });
    expect(manifest.defaults).toBe('commercial');
    expect(manifest.rules).not.toContainEqual(expect.objectContaining({ path: 'src/plc/ik-target-bind-st.ts' }));
    expect(eagerGraphPaths(path).filter(p => /\/src\/(?:plc|plugins\/plc)\//.test(p.replace(/\\/g, '/')))).toEqual([]);
  }, STARTUP_GRAPH_TIMEOUT_MS);

  it('defers the injected internal PLC body until ensure and activates it only once', async () => {
    const { register } = await import('../../realvirtual-WebViewer-Private~/src/features/plc.register');
    const viewer = {} as RVViewer;
    const features = new FeatureLoader(viewer);
    Object.assign(viewer, { features });
    const activate = vi.fn();
    const load = vi.fn(async () => ({ activate }));
    await register(viewer, load);
    expect(features.isDeclared('plc')).toBe(true);
    expect(load).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    await features.ensure('plc', 'command:ik.target.setPlcName');
    await features.ensure('plc', 'component:MotionTarget');
    expect(load).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledExactlyOnceWith(viewer);
  });

  it('uses the injected PLC body on the compatibility path without a feature loader', async () => {
    const { register } = await import('../../realvirtual-WebViewer-Private~/src/features/plc.register');
    const viewer = {} as RVViewer;
    const activate = vi.fn();
    const load = vi.fn(async () => ({ activate }));
    await register(viewer, load);
    expect(load).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledExactlyOnceWith(viewer);
  });

  it('the asset-editor stub has no value import from the editor body and matches the manifest', () => {
    const stubPath = resolve(PRIVATE, 'src/features/asset-editor.register.ts');
    const stub = readFileSync(stubPath, 'utf8');
    const intoEditor = valueImports(stub).filter((s) => resolvesIntoEditor(stubPath, s));
    expect(intoEditor).toEqual([]);
    expect(stub).toMatch(/load:\s*\(\)\s*=>\s*import\('\.\/asset-editor\.body'\)/);
    const activation = /const ACTIVATION = \[([^\]]*)\]/.exec(stub)?.[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean);
    expect(activation).toEqual(find('asset-editor')?.activation);
    expect(existsSync(resolve(PRIVATE, 'src/features/asset-editor.body.ts'))).toBe(true);
  });

  // plan-680: DES moved into the AGPL core. Its stub, body and triggers are checked by
  // tests/des/des-public-boundary.node.test.ts (no private path, runs in the community
  // edition); here only the private side must have let go of it, or both repos would
  // declare `des` (repo skew).
  it('des is no longer a private feature (core since plan-680)', () => {
    expect(registrations.des).toBeUndefined();
    expect(find('des')).toBeUndefined();
    expect(existsSync(resolve(PRIVATE, 'src/features/des.register.ts'))).toBe(false);
    expect(existsSync(resolve(PRIVATE, 'src/features/des.body.ts'))).toBe(false);
    expect(existsSync(resolve(PRIVATE, 'src/plugins/des'))).toBe(false);
  });

  it('nothing imports DES through the private alias any more', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(resolve(ROOT, 'src'))) {
      if (file.replace(/\\/g, '/').includes('/src/private-stubs/')) continue;
      // Static, dynamic and type imports alike — the private tree has no DES since plan-680.
      for (const m of readFileSync(file, 'utf8').matchAll(/['"](@rv-private\/plugins\/des\/[^'"]*)['"]/g)) {
        offenders.push(`${relative(ROOT, file)} → ${m[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('every editor module that startup code imports statically is a leaf', () => {
    const leaves = new Set<string>();
    // Public code: static `@rv-private/plugins/asset-editor/<x>` value imports.
    for (const file of sourceFiles(resolve(ROOT, 'src'))) {
      if (file.replace(/\\/g, '/').includes('/src/private-stubs/')) continue;
      for (const spec of valueImports(readFileSync(file, 'utf8'))) {
        const m = /^@rv-private\/plugins\/asset-editor\/(.+)$/.exec(spec);
        if (m) leaves.add(resolve(EDITOR, m[1]));
      }
    }
    // Private startup adapters outside the editor that reach into it.
    for (const file of sourceFiles(resolve(PRIVATE, 'src'))) {
      const norm = file.replace(/\\/g, '/');
      if (norm.startsWith(EDITOR.replace(/\\/g, '/')) || norm.endsWith('/features/asset-editor.body.ts')) continue;
      for (const spec of valueImports(readFileSync(file, 'utf8'))) {
        if (spec.startsWith('.') && resolvesIntoEditor(file, spec)) leaves.add(resolve(dirname(file), spec));
      }
    }
    expect(leaves.size).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const leaf of leaves) {
      const path = [`${leaf}.ts`, `${leaf}.tsx`, resolve(leaf, 'index.ts')].find((p) => existsSync(p));
      expect(path, `leaf ${leaf} not found`).toBeDefined();
      for (const spec of valueImports(readFileSync(path!, 'utf8'))) {
        if (resolvesIntoEditor(path!, spec)) offenders.push(`${relative(PRIVATE, path!)} → ${spec}`);
      }
    }
    expect(offenders, 'an editor module imported by startup code imports the editor body').toEqual([]);
  });

  // Phase 4 (§2.4.5): the leaves public code needs live in `asset-editor/shared/`, each with
  // a public stub at the same path, and nothing addresses them at the old location.
  it('public code reaches the editor only through asset-editor/shared/', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(resolve(ROOT, 'src'))) {
      if (file.replace(/\\/g, '/').includes('/src/private-stubs/')) continue;
      for (const spec of valueImports(readFileSync(file, 'utf8'))) {
        if (spec.startsWith('@rv-private/plugins/asset-editor/') && !spec.startsWith('@rv-private/plugins/asset-editor/shared/')) {
          offenders.push(`${relative(ROOT, file)} → ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('every asset-editor/shared module has a public stub and imports nothing from the editor body', () => {
    const shared = resolve(EDITOR, 'shared');
    const stubs = resolve(ROOT, 'src/private-stubs/plugins/asset-editor/shared');
    const missing: string[] = [];
    const offenders: string[] = [];
    for (const file of sourceFiles(shared)) {
      if (!existsSync(resolve(stubs, relative(shared, file)))) missing.push(relative(shared, file));
      for (const spec of valueImports(readFileSync(file, 'utf8'))) {
        if (!resolvesIntoEditor(file, spec)) continue;
        const target = resolve(dirname(file), spec).replace(/\\/g, '/');
        if (!target.startsWith(shared.replace(/\\/g, '/'))) offenders.push(`${relative(PRIVATE, file)} → ${spec}`);
      }
    }
    expect(missing).toEqual([]);
    expect(offenders).toEqual([]);
  });
});
