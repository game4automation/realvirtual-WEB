// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * robot-export-lazy.node.test.ts — plan-773 §8 T6: the robot program export
 * does not grow the default load.
 *
 * ## Why this is a SOURCE test and not a network one
 *
 * The house rule (2026-10-23) is that the FEATURE CODE is lazy, not merely a
 * binary blob, and that the proof is the BUILD IMPORT GRAPH rather than a
 * network protocol: a request that never fires proves nothing about what is
 * already sitting in the entry chunk. So this walks the static graph from
 * `src/main.ts` with the same walker `tests/bundle-eager-imports.node.test.ts`
 * uses (`tests/helpers/static-import-graph.ts`) and asserts three things:
 *
 * 1. No module of `src/core/robot-program/` is statically reachable from the
 *    entry — not the model, not the converter, not the vendor catalogue.
 * 2. Not from the MCP bridge chunk either. That is stricter than T6 asks for
 *    and is plan-773 §2.5 taken literally (*"`src/core/robot-program/**` is
 *    never statically imported"*): the bridge is loaded in every session that
 *    talks to an agent, so letting the export core ride along with it would
 *    make "lazy" mean "one chunk later" rather than "on use".
 * 3. Each vendor is reached by its OWN literal `import()`. A computed
 *    specifier (`./vendors/${id}`) makes Rollup emit a glob of every match into
 *    ONE chunk, which looks dynamic and is not per-vendor — the single thing
 *    plan-773 §2.3 bought by choosing a TypeScript port over a WASM core.
 *
 * The runtime half (the chunks really do load, and only the asked-for vendor
 * does) is covered where it can be observed: `robot-program-vendors.node.test.ts`
 * loads each vendor through `loadRobotPostProcessor` and asserts the class that
 * comes back.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  dynamicSpecifiers, eagerGraphPaths, resolveSpec, REPO_ROOT as ROOT, norm,
} from './helpers/static-import-graph';
import { ROBOT_VENDOR_IDS } from '../src/core/robot-program/rv-robot-vendors';

const EXPORT_CORE = 'src/core/robot-program/';
const VENDORS_MODULE = resolve(ROOT, 'src/core/robot-program/rv-robot-vendors.ts');

/** Files of the export core inside one static graph. */
function exportCoreIn(entry: string): string[] {
  return eagerGraphPaths(resolve(ROOT, entry)).filter((f) => f.includes(EXPORT_CORE));
}

describe('plan-773 T6 — the export core stays out of the default load', () => {
  it('walks a real graph (so an empty result means absence, not a broken walker)', () => {
    expect(eagerGraphPaths(resolve(ROOT, 'src/main.ts')).length).toBeGreaterThan(100);
  });

  it('no module of src/core/robot-program/ is reachable from src/main.ts', () => {
    expect(exportCoreIn('src/main.ts')).toEqual([]);
  });

  it('nor from the MCP bridge chunk (plan-773 §2.5, taken literally)', () => {
    expect(exportCoreIn('src/plugins/mcp-bridge-plugin.ts')).toEqual([]);
  });

  it('nor from the embed entry', () => {
    expect(exportCoreIn('src/embed/rv-embed-viewer.ts')).toEqual([]);
  });

  it('keeps rig authoring and physical export flange selection outside startup', () => {
    for (const entry of ['src/main.ts', 'src/embed/rv-embed-viewer.ts']) {
      const graph = eagerGraphPaths(resolve(ROOT, entry));
      expect(graph.some(f => f.endsWith('/core/engine/rv-robot-chain.ts')), entry).toBe(true);
      expect(graph.some(f => f.endsWith('/core/engine/rv-robot-rig.ts')), entry).toBe(false);
      expect(graph.some(f => f.endsWith('/core/engine/rv-robot-flange.ts')), entry).toBe(false);
    }
    for (const entry of ['src/main.ts', 'src/embed/rv-embed-viewer.ts', 'src/plugins/mcp-bridge-plugin.ts']) {
      expect(eagerGraphPaths(resolve(ROOT, entry)).some(f => f.endsWith('/rv-mcp-robot-program-export.ts')), entry).toBe(false);
    }
    expect(exportCoreIn('src/plugins/mcp-bridge/rv-mcp-robot-program-export.ts')).toEqual([]);
  });

  it('loads the export window body only on open, even after robot feature activation (plan-2459)', () => {
    const feature = eagerGraphPaths(resolve(ROOT, 'src/features/robot-quick-program.body.ts')).map(norm);
    expect(feature.some(file => file.endsWith('/RobotExportWindowsHost.tsx'))).toBe(true);
    expect(feature.some(file => file.endsWith('/RobotProgramExportWindow.tsx'))).toBe(false);
    expect(exportCoreIn('src/features/robot-quick-program.body.ts')).toEqual([]);
    expect(exportCoreIn('src/core/hmi/RobotProgramExportWindow.tsx')).toEqual([]);
    const host = readFileSync(resolve(ROOT, 'src/core/hmi/RobotExportWindowsHost.tsx'), 'utf8');
    expect(dynamicSpecifiers(host)).toContain('./RobotProgramExportWindow');
  });

  it('keeps reachability out of startup and the numerical check out of the feature graph (plan-2459 3a)', () => {
    const startup = eagerGraphPaths(resolve(ROOT, 'src/main.ts')).map(norm);
    const feature = eagerGraphPaths(resolve(ROOT, 'src/features/robot-quick-program.body.ts')).map(norm);
    for (const name of ['rv-robot-reach-cache.ts', 'robot-reach-events.ts', 'robot-reach-command.ts', 'robot-command-descriptors.ts']) {
      expect(startup.some(file => file.endsWith(`/${name}`)), name).toBe(false);
      expect(feature.some(file => file.endsWith(`/${name}`)), name).toBe(true);
    }
    expect(feature.some(file => file.endsWith('/rv-mcp-robot-check.ts'))).toBe(false);
    expect(feature.some(file => file.endsWith('/rv-mcp-robot-tools.ts'))).toBe(false);
  });

  it('the two callers reach it by import() — so the absence above is laziness, not omission', () => {
    const bridge = readFileSync(resolve(ROOT, 'src/plugins/mcp-bridge/rv-mcp-robot-tools.ts'), 'utf8');
    const command = readFileSync(resolve(ROOT, 'src/plugins/mcp-bridge/rv-mcp-robot-program-export.ts'), 'utf8');
    const ui = readFileSync(resolve(ROOT, 'src/core/hmi/RobotProgramExportWindow.tsx'), 'utf8');
    expect(dynamicSpecifiers(bridge)).toContain('./rv-mcp-robot-program-export');
    expect(dynamicSpecifiers(command).filter((s) => s.includes('robot-program/')).length).toBeGreaterThan(0);
    expect(dynamicSpecifiers(ui).filter((s) => s.includes('robot-program/')).length).toBeGreaterThan(0);
  });

  it('keeps the inspector window action behind the on-render boundary while registering the fields eagerly', () => {
    const renderer = 'src/core/hmi/rv-ik-path-field-renderer.tsx';
    const row = 'src/core/hmi/RobotProgramExportRow.tsx';
    expect(eagerGraphPaths(resolve(ROOT, 'src/main.ts')).some(file => file.endsWith(renderer))).toBe(true);
    for (const entry of ['src/main.ts', 'src/embed/rv-embed-viewer.ts', renderer]) {
      const graph = eagerGraphPaths(resolve(ROOT, entry));
      expect(graph.some(file => file.endsWith(row)), entry).toBe(false);
    }
    const registration = readFileSync(resolve(ROOT, 'src/core/hmi/rv-ik-path-field-renderer.body.tsx'), 'utf8');
    expect(dynamicSpecifiers(registration)).toContain('./RobotProgramExportRow');
    expect(exportCoreIn(row)).toEqual([]);
  });
});

describe('plan-773 T6 — every vendor is its own chunk', () => {
  const src = readFileSync(VENDORS_MODULE, 'utf8');
  const dyn = dynamicSpecifiers(src);

  it('the catalogue holds one literal import() per vendor', () => {
    expect(dyn.filter((s) => s.startsWith('./vendors/'))).toHaveLength(ROBOT_VENDOR_IDS.length);
    for (const spec of dyn.filter((s) => s.startsWith('./vendors/'))) {
      expect(resolveSpec(VENDORS_MODULE, spec), spec).not.toBeNull();
    }
  });

  it('no COMPUTED specifier — a template literal would collapse the vendors into one chunk', () => {
    expect(/import\s*\(\s*[`'"][^`'"]*\$\{/.test(src), 'rv-robot-vendors.ts').toBe(false);
  });

  it('the catalogue itself does not statically import a single vendor', () => {
    const reachable = eagerGraphPaths(VENDORS_MODULE).map(norm);
    expect(reachable.filter((f) => f.includes('/robot-program/vendors/'))).toEqual([]);
  });

  it('a vendor does not pull a sibling vendor in with it', () => {
    for (const id of ROBOT_VENDOR_IDS) {
      const file = resolve(ROOT, `src/core/robot-program/vendors/rv-${id === 'abb-rapid' ? 'abb-rapid' : 'sew-srlprg'}.ts`);
      const others = eagerGraphPaths(file).filter((f) => f.includes('/robot-program/vendors/') && !norm(f).endsWith(norm(file).split('/').pop()!));
      expect(others, id).toEqual([]);
    }
  });
});
