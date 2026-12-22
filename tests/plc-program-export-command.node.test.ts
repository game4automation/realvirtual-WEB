// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2459 Phase 4c: the open descriptor of `plc.program.export` (tier-boundary 6, commands-mcp 1/5/7, plugins 9).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry, CommandRegistry } from '../src/core/hmi/rv-command-registry';
import {
  PLC_PROGRAM_EXPORT_GATE_UNAVAILABLE, ensurePlcProgramExportCommandRegistered, plcProgramExportDescriptor,
} from '../src/core/hmi/plc-program-export-command-descriptors';
import { PLC_PROGRAM_EXPORT_UNAVAILABLE, registerPlcProgramExportImpl } from '../src/core/hmi/plc-program-export-command-impl';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';

const cleanups: (() => void)[] = [];
beforeEach(() => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['plc.program.export']);
  cleanups.push(commandRegistry.register(plcProgramExportDescriptor()));
});
afterEach(() => {
  cleanups.splice(0).reverse().forEach(off => off());
  commandRegistry.attachViewer(undefined); vi.unstubAllGlobals();
});
function host(declared: boolean, ensure = vi.fn(async () => {})): RVViewer {
  return { modes: { activeMode: 'hmi' }, features: { isDeclared: () => declared, ensure },
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) } } as unknown as RVViewer;
}
async function query(viewer: RVViewer, args: unknown = { programPath: 'Cell/PLC' }) {
  return JSON.parse(await new McpCommandTools(() => viewer).webQuery('plc.program.export', JSON.stringify(args)));
}
const value = { fileName: 'Main.st', text: '(* header *)\nPROGRAM Main\nEND_PROGRAM\n', warnings: [] };

describe('plc.program.export open descriptor', () => {
  it('is a read command with a programPath schema, registered once by both MCP bootstrap paths', () => {
    const registry = new CommandRegistry();
    ensurePlcProgramExportCommandRegistered(registry); ensurePlcProgramExportCommandRegistered(registry);
    expect(registry.list().map(d => d.id)).toEqual(['plc.program.export']);
    const descriptor = registry.get('plc.program.export')!;
    expect(descriptor).toMatchObject({ readOnly: true, toolClass: 'read', scope: 'none', macro: false,
      argsSchema: { programPath: 'string' } });
    expect(commandClassOf(descriptor)).toBe('read');
    const bootstrap = readFileSync(new URL('../src/plugins/mcp-bridge/rv-mcp-command-bootstrap.ts', import.meta.url), 'utf8');
    expect(bootstrap.match(/ensurePlcProgramExportCommandRegistered\(\);/g)).toHaveLength(2);
  });

  it('the public seam never reaches private code (tier-boundary 5/6)', () => {
    for (const file of ['plc-program-export-command-impl.ts', 'plc-program-export-command-descriptors.ts']) {
      const text = readFileSync(new URL(`../src/core/hmi/${file}`, import.meta.url), 'utf8');
      expect(text, file).not.toMatch(/@rv-private|realvirtual-WebViewer-Private/);
    }
    const seam = readFileSync(new URL('../src/core/hmi/plc-program-export-command-impl.ts', import.meta.url), 'utf8');
    expect(seam).not.toMatch(/import\(/);
  });

  it('answers unavailable with the gate off, without ensuring the feature or running the implementation', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const ensure = vi.fn(async () => {}), viewer = host(true, ensure), run = vi.fn(() => value);
    cleanups.push(registerPlcProgramExportImpl(viewer, { enabled: () => true, run }));
    expect(await query(viewer)).toMatchObject({ ok: false, kind: 'unavailable', error: PLC_PROGRAM_EXPORT_GATE_UNAVAILABLE });
    expect(ensure).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
  });

  it('answers unavailable without the commercial PLC feature, never unknown', async () => {
    const ensure = vi.fn(async () => {});
    expect(await query(host(false, ensure))).toMatchObject({ ok: false, error: PLC_PROGRAM_EXPORT_UNAVAILABLE });
    expect(ensure).not.toHaveBeenCalled();
    expect(await query(host(true))).toMatchObject({ ok: false, error: PLC_PROGRAM_EXPORT_UNAVAILABLE });
  });

  it('refuses a missing programPath with the same reason for every view', async () => {
    const run = vi.fn(() => value), viewer = host(true);
    cleanups.push(registerPlcProgramExportImpl(viewer, { enabled: () => true, run }));
    expect(await query(viewer, {})).toMatchObject({ ok: false, error: 'programPath must name a PLCProgram' });
    expect(run).not.toHaveBeenCalled();
  });

  it('ensures plc with command:plc.program.export and returns the private answer through web_query', async () => {
    const run = vi.fn(() => value);
    const ensure = vi.fn(async () => { cleanups.push(registerPlcProgramExportImpl(viewer, { enabled: () => true, run })); });
    const viewer = host(true, ensure);
    expect(await query(viewer)).toMatchObject({ ok: true, value });
    expect(ensure).toHaveBeenCalledWith('plc', 'command:plc.program.export');
    expect(await query(viewer)).toMatchObject({ ok: true, value });
    expect(run).toHaveBeenCalledWith(expect.anything(), { programPath: 'Cell/PLC' });
  });
});

// plan-2665 §9.2 block 2. This WEB test now imports Private scenarios: regenerate gen-private-test-excludes.
// Imports are inside the new cases so the existing open-descriptor regressions remain collectable by themselves.
describe('plan-2665: generated document export through the real public read door', () => {
  // Keep cold Commercial module transformation out of the per-command timeout.
  beforeAll(async () => {
    await import('../../realvirtual-WebViewer-Private~/tests/helpers/ik-path-st-export-scenarios');
    await import('../../realvirtual-WebViewer-Private~/src/plc/ik-path-to-st');
    await import('../src/core/editor/rv-asset-executors');
  }, 120_000);
  afterEach(() => vi.restoreAllMocks());
  async function realExport(viewer: unknown, _runtime: unknown, programPath: string) {
    const { plcProgramExportCommandImpl } = await import('../../realvirtual-WebViewer-Private~/src/plugins/plc/plc-program-export-command');
    const v = viewer as RVViewer;
    cleanups.push(registerPlcProgramExportImpl(v, plcProgramExportCommandImpl));
    const result = await query(v, { programPath });
    if (!result.ok) throw new Error(result.error ?? result.reason);
    return result.value;
  }
  it.each([false, true].flatMap(rail => [false, true].map(reload => ({ rail, reload }))))
    ('export without deployment compiles without warnings, rail=$rail reload=$reload', async ({ rail, reload }) => {
      vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointBinding', 'plc.program.export', 'plc.motion.coordSystems']);
      const { assertUndeployedPathExport } = await import('../../realvirtual-WebViewer-Private~/tests/helpers/ik-path-st-export-scenarios');
      await assertUndeployedPathExport(cleanups, rail, reload, realExport);
    });
  it.each(['missing', 'ambiguous', 'wrong-type', 'incomplete'] as const)('surfaces %s GVL failure without writes or zero substitution', async kind => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointBinding', 'plc.program.export']);
    const { assertInvalidDocumentGvl } = await import('../../realvirtual-WebViewer-Private~/tests/helpers/ik-path-st-export-scenarios');
    await assertInvalidDocumentGvl(cleanups, kind, realExport);
  });
  it('exports the existing valid session in preference to stored start values', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointBinding', 'plc.program.export']);
    const { assertPublishedSessionWins } = await import('../../realvirtual-WebViewer-Private~/tests/helpers/ik-path-st-export-scenarios');
    await assertPublishedSessionWins(cleanups, realExport);
  });
});
