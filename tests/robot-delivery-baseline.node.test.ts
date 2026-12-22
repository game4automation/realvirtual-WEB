// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { exportRobotProgram, type RobotProgramExportContext } from '../src/plugins/mcp-bridge/rv-mcp-robot-program-export';
import { createIkCommandDescriptors } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { newRobotMoveInstruction, newRobotProgram } from '../src/core/robot-program/rv-robot-program';
import { registerRobotProgramSource } from '../src/core/robot-program/rv-robot-program-source';
import { ROBOT_VENDORS } from '../src/core/robot-program/rv-robot-vendors';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';

beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', []));
afterEach(() => vi.unstubAllGlobals());
const cleanup: Array<() => void> = [];
let exportRobot: RVIKPath['robot'];
beforeAll(async () => {
  // These two exporters shipped in 6.9.1 through the existing commercial feature.
  // Activate that production registration, with all six development gates closed.
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  const { registerRobotProgramVendors } = await import('@rv-private/features/robot-program-export.body');
  cleanup.push(registerRobotProgramVendors());
  const { urProgramRig } = await import('../../realvirtual-WebViewer-Private~/tests/helpers/ur-program-rig');
  const rig = await urProgramRig(); exportRobot = rig.robot; cleanup.push(rig.dispose);
  cleanup.push(registerRobotProgramSource({ id: 'delivery-baseline', async build() {
    const program = newRobotProgram(); program.Name = 'DeliveryBaseline';
    program.Instructions = [{ ...newRobotMoveInstruction(), AnglesSource: 'baked', JointAngles: [10, -20, 30, 40, -50, 60] }];
    return program;
  } }));
});
afterAll(() => { cleanup.reverse().forEach(off => off()); vi.unstubAllGlobals(); });

const context: RobotProgramExportContext = {
  getViewer: () => undefined,
  tierBlock: () => ({ tier: 'commercial', maxLiveSolvingRobots: 1, canSolveCobot: true, canSolveChain: true }),
  findPath: () => ({ path: 'Cell/Path', robotPath: 'Cell/Robot', ikPath: { robot: exportRobot } as RVIKPath }),
  problemsFor: () => [],
};

it.each([
  ['abb-rapid', '.mod', 'MODULE'], ['sew-srlprg', '.srlprg', 'PROGRAM'],
  ['ur-script', '.script', 'def '], ['kuka-krl', '.src', 'DEF '],
])('customer defaults retain ik.program.export for %s', async (vendor, extension, marker) => {
  expect(createIkCommandDescriptors().find(d => d.id === 'ik.program.export')).toMatchObject({ available: true });
  expect(ROBOT_VENDORS[vendor]).toBeDefined();
  const result = JSON.parse(await exportRobotProgram(context, vendor, undefined, true, false, false, undefined, 'delivery-baseline'));
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, vendorId: vendor, downloaded: false });
  expect(result.files.some((file: { fileName: string; content: string }) => file.fileName.endsWith(extension) && file.content.includes(marker))).toBe(true);
});

it('an open descriptor for a withheld feature answers unavailable before loading its implementation', async () => {
  const withheldFeatureId = 'robot-tool-tcp', features = new FeatureLoader(null);
  const registry = new CommandRegistry();
  const load = vi.fn(async () => { await features.ensure(withheldFeatureId, 'command:delivery.withheld'); return null; });
  registry.register({ id: 'delivery.withheld', label: 'Withheld tool TCP', readOnly: true, scope: 'none',
    available: features.isDeclared(withheldFeatureId), unavailableReason: 'unavailable', argsSchema: {}, impl: load });
  expect(registry.get('delivery.withheld')).toBeDefined();
  const result = await registry.execute('delivery.withheld', {}, { origin: 'mcp' });
  expect(result).toMatchObject({ ok: false, kind: 'unavailable', reason: 'unavailable' });
  if (!result.ok) expect(result.kind).not.toBe('unknown');
  expect(load).not.toHaveBeenCalled();
});
