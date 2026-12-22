// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const write = (path: string, text: string) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };
export const alwaysDeliveredDocs = [
  'doc-webviewer.md', 'doc-extending-webviewer.md', 'doc-scripting.md', 'doc-behaviors.md',
  'doc-behavior-modelling.md', 'doc-events-and-hooks.md', 'doc-signal-architecture.md',
  'doc-webviewer-interface.md', 'doc-document-linking.md', 'doc-web-debugging.md',
  'doc-ai-integration.md', 'doc-unity-to-web.md', 'doc-lifecycle.md', 'doc-persistence.md',
  // Added to ALWAYS_DELIVERED_DOCS by "ship doc-node-paths.md to customers"; the generated
  // workspace guide links it, so a fixture core without it produces a broken-link failure.
  'doc-node-paths.md',
  // Same case, plan-2059: shipped docs link the DES snapshot developer contract.
  'doc-des-snapshot.md',
  // Same case, plan-2061: shipped docs link the DES randomness contract.
  'doc-des-randomness.md',
  'doc-des-scripting.md',
  // Same case, added to ALWAYS_DELIVERED_DOCS by "ship doc-ui-visibility.md, which a delivered
  // doc links to": without it in the fixture core the generated guide links a file that the
  // staged workspace does not carry.
  'doc-ui-visibility.md',
  // Same case again: README.md is a CORE_FILE, always delivered, and its documentation index
  // links here.
  'doc-signal-connection-logic.md',
  // And again, from the 6.3.19 release branch: doc-webviewer.md sends the reader here for the
  // path/AGV task primitive, so the delivered guide links a file the staged workspace must carry.
  'doc-path-fleet-control.md',
  // And again: doc-extending-webviewer.md links the entity stream guide for plugin authors.
  'doc-entity-stream.md',
  // Experiment manager documentation belongs to the private commercial module.
  'doc-getting-started.md', 'doc-projects.md', 'doc-project-plugin-example.md',
  // And again, plan-604: the publish guide. The generated workspace guide links it, so a
  // fixture core without the file stages a workspace whose own index points at nothing.
  'doc-publishing.md',
  'doc-embedding.md', 'doc-migration.md',
  // Moved out of CONDITIONAL_DELIVERED_DOCS by plan-739: the layout planner is statically
  // imported by src/main.ts and the multiuser connection modes live in src/core/hmi, so both
  // documents describe code every customer already receives. The gate map is now empty.
  'doc-layout-planner.md',
  'doc-multiuser-system.md',
];
// Recipes the delivery copies verbatim out of the core repo's `recipes/` instead of generating
// them (STATIC_CORE_RECIPES in _workspace-lib.mjs). The fixture core must carry them, otherwise
// it is not a faithful stand-in for the repository the delivery reads from.
export const staticCoreRecipes = ['kinematize-cad-import.md'];

// The real provisioning helper lives in the private sibling repo (internal ops
// tooling must never reach the public AGPL remote), so the fixture stands in for
// it — the delivery only copies the file, it never interprets its contents.
const PROVISION_INFLUX_FIXTURE = [
  '// SPDX-License-Identifier: LicenseRef-realvirtual-commercial',
  'export function provisionInflux() { return null; }',
  '',
].join('\n');

export function workspaceFixture(temporary: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'rv-workspace-test-'));
  temporary.push(root);
  const core = join(root, 'core');
  const privateRoot = join(root, 'private');
  write(join(core, 'src', 'main.ts'), 'export {};');
  write(join(core, 'public', 'settings.json'), '{}');
  write(join(core, 'public', 'aasx', 'demo.aasx'), 'fixture');
  // The DEMO project, as ONE FOLDER (plan-737). It is filtered out of a customer
  // deploy by a single subdirectory rule now — the same shape as `scenes/` and
  // `aasx/` — and delivered to the customer as `projects/demo-realvirtual/`.
  write(join(core, 'public', 'demo-realvirtual', 'project.json'), JSON.stringify({
    schemaVersion: 2, id: 'prj_sample', name: 'DemoRealvirtual', kind: 'demo',
    settings: { defaultModel: 'DemoRealvirtualWeb.glb' },
    documents: [{ id: 'doc_a', name: 'Demo', path: 'DemoRealvirtualWeb.glb' }],
  }));
  write(join(core, 'package.json'), '{"name":"core","version":"1.0.0"}');
  write(join(core, 'package-lock.json'), '{"lockfileVersion":3}');
  write(join(core, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: {} } }));
  write(join(core, 'webviewer.mcp.md'), '# realvirtual WEB MCP Tools fixture');
  for (const name of staticCoreRecipes) {
    write(join(core, 'recipes', name), `# ${name} fixture\n`);
  }
  // Internal ops helper: lives in the private repo, not on the public remote.
  write(join(privateRoot, 'scripts', 'provision-influx.mjs'), PROVISION_INFLUX_FIXTURE);
  // The delivered reference model is bundled in the core tree's own public/ — staging throws
  // when it is missing, so every fixture carries it.
  write(join(core, 'public', 'demo-realvirtual', 'DemoRealvirtualWeb.glb'), 'fixture:demo-glb');
  write(join(core, 'public', 'demo-realvirtual', 'DemoRealvirtualWeb.settings.json'), '{}');
  write(join(privateRoot, 'scripts', 'get-dependencies.mjs'), '// get-dependencies fixture\n');
  // The shared launcher functions are delivered from the installer payload into the workspace, so
  // the fixture has to carry the same layout the private repository has.
  write(join(privateRoot, 'installer', 'payload', 'rv-launcher.ps1'), 'function Get-RvWorkspaceId { }\n');
  // The optional on-premise appliance ships as a top-level folder from the commercial tier. The
  // fixture carries the runtime artefacts that must NOT travel with it, so the exclusions are
  // covered by every staging test rather than only by the dedicated one.
  write(join(privateRoot, 'appliance', 'install.sh'), '#!/usr/bin/env bash\nset -euo pipefail\n');
  write(join(privateRoot, 'appliance', 'setup-appliance.ps1'), '# appliance bootstrap fixture\n');
  write(join(privateRoot, 'appliance', 'env.sample'), 'RV_APPLIANCE_HOST=<host>\n');
  write(join(privateRoot, 'appliance', 'lib', 'decide.sh'), '# decide fixture\n');
  write(join(privateRoot, 'appliance', '.env'), 'RV_ADMIN_PASSWORD=must-not-ship\n');
  write(join(privateRoot, 'appliance', 'state', 'resume.json'), '{"phase":"E"}');
  write(join(privateRoot, 'appliance', 'tests', 'node_modules', 'vitest', 'index.js'), 'module.exports = {};');
  const referencedImages = [
    'realvirtual-web-demo.jpg', 'screenshot-hmi-overview.png', 'screenshot-layout-planner.jpg',
    'screenshot-drive-chart.png', 'screenshot-hierarchy.png', 'screenshot-settings.png',
  ];
  write(join(core, 'README.md'), '# Core\n\n'
    + referencedImages.map(name => `![${name}](docs/images/${name})`).join('\n')
    + '\n\n[Deploy](doc-deploy.md) [Agent guide](CLAUDE.md) [.claude commands](.claude/commands/)');
  for (const name of referencedImages) write(join(core, 'docs', 'images', name), `image:${name}`);
  write(join(core, 'docs', 'images', 'unreferenced.png'), 'must not ship');
  for (const name of alwaysDeliveredDocs) write(join(core, name), `# ${name}\n`);
  write(join(core, 'DESIGN.md'), '# Customer UI design system\n');
  write(join(core, 'doc-layout-planner.md'), '# Layout planner\n\n![Planner](docs/images/screenshot-layout-planner.jpg)\n');
  write(join(core, 'doc-multiuser-system.md'), '# Multiuser\n');
  for (const name of ['doc-deploy.md', 'doc-plc-programming.md', 'contract-bake-picking.md', 'PRODUCT.md']) {
    write(join(core, name), `# forbidden ${name}\n`);
  }
  write(join(core, 'schema', 'v1', 'rv-odt.json'), '{"title":"rv-odt fixture"}');
  for (const name of ['editor.md', 'layout.md', 'simulation.md', 'plc.md', 'des.md']) {
    write(join(core, 'src', 'plugins', 'mcp-bridge', 'help', name), `# ${name} fixture\n`);
  }
  write(join(core, 'src', 'private-stubs', 'plugins', 'des', 'hmi', 'event-queue-overlay.tsx'), [
    "import type { UISlotProps } from '../../../../core/rv-ui-plugin';",
    'export function EventQueueOverlay(_props: UISlotProps): null { return null; }',
  ].join('\n'));
  write(join(core, 'vite.config.ts'), [
    'const normalizedImporter = importer.replace(/\\\\/g, \'/\');',
    "if (!normalizedImporter.includes('realvirtual-WebViewer-Private')",
    "    && !normalizedImporter.includes('realvirtual-web-pro')) return null;",
  ].join('\n'));
  write(join(privateRoot, 'package.json'), '{"name":"private","version":"1.0.0","dependencies":{"safe":"1","@nvidia/test":"1"}}');
  // Shaped like the real private lockfile: one dependency that survives the @nvidia pruning, one
  // that does not, and a transitive package only the pruned one reaches. `npm ci` in the delivered
  // workspace verifies each package against `resolved`/`integrity` from here, so the delivered
  // lockfile must be this file minus @nvidia - not a synthesized stand-in (plan-434 phase 2b).
  write(join(privateRoot, 'package-lock.json'), JSON.stringify({
    name: 'private',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'private', version: '1.0.0', dependencies: { safe: '1', '@nvidia/test': '1' } },
      'node_modules/safe': {
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/safe/-/safe-1.0.0.tgz',
        integrity: 'sha512-safeintegrity==',
        license: 'MIT',
      },
      'node_modules/@nvidia/test': {
        version: '1.0.0',
        resolved: 'https://edge.urm.nvidia.com/artifactory/api/npm/@nvidia/test/-/test-1.0.0.tgz',
        integrity: 'sha512-nvidiaintegrity==',
        dependencies: { 'nvidia-only': '^1.0.0' },
      },
      'node_modules/nvidia-only': {
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/nvidia-only/-/nvidia-only-1.0.0.tgz',
        integrity: 'sha512-nvidiaonlyintegrity==',
      },
    },
  }));
  // NO `LICENSE-commercial.md` here any more (plan-739 F4). Staging used to THROW without it,
  // and every fixture had to carry it for that reason alone; the guard and the copy are both
  // gone, so its absence from the default fixture is now part of what T6 proves.
  write(join(privateRoot, 'tier-manifest.json'), JSON.stringify({
    defaults: 'internal',
    rules: [
      { path: 'src/commercial/safe.ts', tier: 'commercial' },
      { path: 'src/commercial/register.ts', tier: 'commercial', feature: 'commercial-feature' },
      { path: 'src/restricted/**', tier: 'restricted', feature: 'premium' },
      { path: 'src/layout/**', tier: 'restricted', feature: 'layout-planner' },
      { path: 'src/multiuser/**', tier: 'restricted', feature: 'multiuser' },
    ],
    registrations: {
      // `status: 'beta'` is carried by the ONE feature this delivery selects, so both
      // renderings of it — the README list and the FEATURES.md matrix — are asserted
      // against a real generated workspace rather than against the renderer in isolation.
      'commercial-feature': { adapter: './commercial/register', requires: [], status: 'beta' },
      premium: { adapter: './restricted/register', requires: [] },
      'layout-planner': { adapter: './layout/register', requires: [] },
      multiuser: { adapter: './multiuser/register', requires: [] },
    },
  }));
  write(join(privateRoot, 'src', 'commercial', 'safe.ts'), 'export const safe = true;');
  write(join(privateRoot, 'src', 'commercial', 'register.ts'), 'export async function register() {}');
  write(join(privateRoot, 'src', 'restricted', 'register.ts'), 'export async function register() {}');
  write(join(privateRoot, 'src', 'layout', 'register.ts'), 'export async function register() {}');
  write(join(privateRoot, 'src', 'multiuser', 'register.ts'), 'export async function register() {}');
  write(join(privateRoot, 'src', 'internal', 'sentinel.ts'), 'FOREIGN_INTERNAL_SENTINEL');
  write(join(privateRoot, 'projects', 'acme', 'project.json'), JSON.stringify({ name: 'ACME', settings: { defaultModel: 'models/machine.glb' } }));
  write(join(privateRoot, 'projects', 'acme', 'models', 'machine.glb'), 'fixture');
  write(join(privateRoot, 'projects', 'acme', 'plugins', 'chart.tsx'), [
    "import { FloatingPanel } from '../../../../realvirtual-WebViewer~/src/core/hmi/FloatingPanel';",
    'export const chart = FloatingPanel;',
  ].join('\n'));
  write(join(privateRoot, 'projects', 'acme', 'plugins', 'energy-chart.tsx'), 'export const energyChart = null;');
  write(join(privateRoot, 'projects', 'acme', 'plugins', 'index.ts'), 'export {};');
  const delivery = {
    project: 'ACME', tier: 'commercial' as const, restrictedFeatures: [] as string[], remote: 'git@example.invalid:acme.git',
    mirror: null, connectChannel: 'stable' as const, connectLicenseKey: 'RVC1-PLACEHOLDER', projectKey: 'acme',
  };
  return { core, privateRoot, delivery };
}

