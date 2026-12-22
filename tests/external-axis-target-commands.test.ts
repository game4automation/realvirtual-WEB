// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { Euler, Matrix4, Quaternion, Vector3 } from 'three';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { ensureIkCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { McpMacroTools } from '../src/plugins/mcp-bridge/rv-mcp-macro-tools';
import { macroBookOf, macroJobs, macroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { replayMacro } from '../src/plugins/mcp-bridge/rv-mcp-macro-replay';
import { executeValue } from './helpers/execute-value';
import { authoringRailFixture, INITIAL, MOVED } from './helpers/external-axis-authoring-fixture';

let rig: Awaited<ReturnType<typeof authoringRailFixture>> | null = null;
const state = vi.hoisted(() => ({ store: null as SceneStore | null }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => state.store }));
vi.mock('../src/core/hmi/scene/scene-store-ref', () => ({ getSceneStore: () => state.store }));
afterEach(() => {
  macroRecorder._resetForTest(); macroJobs._resetForTest(); setActiveAssetContext(null);
  state.store?.dispose(); state.store = null; rig?.boot.h.dispose(); rig = null;
  resetExternalAxisLinks(); resetProblemsForTests();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.restoreAllMocks();
});

function pose(world: Matrix4) {
  const p = new Vector3(), q = new Quaternion(), s = new Vector3(); world.decompose(p, q, s);
  const e = new Euler().setFromQuaternion(q, 'XYZ');
  return { positionJson: JSON.stringify(p.toArray()), rotationJson: JSON.stringify([e.x, e.y, e.z].map(v => v * 180 / Math.PI)) };
}

it.each(['Fixed', 'Auto'] as const)('add/set/solve commit the matching rail and joints and replay resolved macro lines through impl.run (%s)', async mode => {
  ensureIkCommandsRegistered(); rig = await authoringRailFixture(true, mode, { ikPathVisualizer: false });
  const e = rig;
  // IK node ops and the macro book must use the same scene document.
  setActiveAssetContext(null);
  const store = state.store = new SceneStore(e.viewer);
  const document = store.document;
  const run = async (command: string, args: Record<string, unknown>) => JSON.parse(await executeValue(e.viewer, command, args));
  const macros = new McpMacroTools(() => e.viewer);
  expect(JSON.parse(await macros.webMacroRecordStart('targets'))).toMatchObject({ recording: 'targets' });
  const added = await run('ik.target.add', { pathPath: e.registry.getPathForNode(e.path.node), name: 'Added', ...pose(e.movedWorld) });
  expect(added).toMatchObject({ ok: true, persistence: 'scene', reachable: true, externalAxisMode: mode, externalAxisMm: mode === 'Auto' ? 900 : 500 });
  expect(document.ops).toHaveLength(1);
  const node = e.registry.getNode(added.path)!;
  expect(node.userData.realvirtual.IKTarget).toMatchObject({ AxisPos: MOVED, ExternalAxisMode: mode, ExternalAxisPos: mode === 'Auto' ? 900 : 500 });
  expect(await run('ik.target.set', { targetPath: added.path, ...pose(e.initialWorld) })).toMatchObject({ ok: true, reachable: true });
  expect(document.ops).toHaveLength(2);
  expect(node.userData.realvirtual.IKTarget).toMatchObject({ AxisPos: INITIAL, ExternalAxisMode: mode, ExternalAxisPos: 500 });
  expect(await run('ik.target.solve', { targetPath: added.path })).toMatchObject({ reachable: true });
  expect(document.ops).toHaveLength(3);
  expect(JSON.parse(await macros.webMacroRecordStop())).toMatchObject({ steps: 3 });
  const lines = macroBookOf(document).macros.get('targets')!.steps;
  expect(lines.map(l => l.kind === 'command' ? l.command : l.kind)).toEqual(['ik.target.add', 'ik.target.set', 'ik.target.solve']);
  for (const [i, line] of lines.entries()) expect(line).toMatchObject({ kind: 'command', args: {
    frozenAngles: i === 0 ? MOVED : INITIAL, railFrozen: { mode, mm: mode === 'Auto' && i === 0 ? 900 : 500, reference: expect.any(Array), startMm: expect.any(Number) },
  } });
  await document.undo(); await document.undo(); await document.undo();
  expect(document.canUndo()).toBe(false);
  expect(e.path.targets).toHaveLength(1);
  e.rail.currentPosition = 2400; e.rail.applyToNode();
  e.robot.getAxisDrives().forEach(d => { d.currentPosition = 123; d.applyToNode(); });
  e.requests.length = 0;
  expect(await replayMacro(e.viewer, 'targets', { signal: new AbortController().signal })).toMatchObject({ ok: true });
  expect(document.ops).toHaveLength(3);
  expect(e.path.targets).toHaveLength(2);
  const replayed = e.path.targets[1];
  expect(replayed.node.userData.realvirtual.IKTarget).toMatchObject({ AxisPos: INITIAL, ExternalAxisMode: mode, ExternalAxisPos: 500 });
  expect(replayed.AxisPos).toEqual(INITIAL);
  expect(replayed.ExternalAxisPos).toBe(500);
  expect(e.requests).toHaveLength(0);
});
