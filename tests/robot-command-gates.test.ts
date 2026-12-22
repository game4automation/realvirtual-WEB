// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authoringRailFixture, INITIAL } from './helpers/external-axis-authoring-fixture';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { robotCommandRefusal, isEditorTestRun, type RobotCommandKind } from '../src/core/hmi/robot-command-gates';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { getActivePersistenceTarget, setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { hoverMenuFor, type HoverMenuContext } from '../src/core/hmi/hover-menu-registry';
import { createIkCommandDescriptors, McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { McpMacroTools } from '../src/plugins/mcp-bridge/rv-mcp-macro-tools';
import { pointEditorDocument } from '../src/core/engine/rv-robot-point-editor';
import { applyAnglesToDrives } from '../src/core/engine/rv-ik-authoring';
import { robotJogOf } from '../src/core/engine/rv-robot-jog';
import { robotManualMotionOf, stepRobotManualMotions, stopAllRobotManualMotions,
  validateRobotManualMotionPresence } from '../src/core/engine/rv-robot-manual-motion';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { robotPreview, type RobotPreviewPort } from '../src/core/engine/rv-robot-preview-port';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { MacroRecorder, macroBookOf } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';

const disposers: Array<() => void> = [];
afterEach(() => {
  robotPreview.current = undefined;
  stopAllRobotManualMotions();
  setActiveEditTarget(null);
  disposers.splice(0).reverse().forEach(dispose => dispose());
  setSceneStore(null as unknown as SceneStore);
  releaseAllAxes(); resetSlotAuthority(); resetExternalAxisLinks();
  ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims(); vi.restoreAllMocks();
});

async function fixture(withRail = false) {
  const f = await authoringRailFixture(withRail, 'Fixed'), { viewer, registry, robot, path, target } = f;
  disposers.push(f.boot.h.dispose);
  viewer.setSimulationPaused('nested-fixture', false);
  f.poseRail(0); applyAnglesToDrives(robot, INITIAL);
  const store = new SceneStore(viewer); setSceneStore(store); disposers.push(() => store.dispose());
  for (const descriptor of createIkCommandDescriptors()) disposers.push(commandRegistry.register(descriptor));
  await commandRegistry.preload(['ik.robot.goTo', 'ik.robot.jog', 'ik.path.run', 'ik.robot.teach', 'ik.target.remove', 'ik.target.add', 'ik.target.insert', 'ik.robot.moveTcp']);
  await viewer.features.ensure('robot-quick-program', 'command:ik.robot.jog');
  // Isolate the command gates from the separate document-saveability provider.
  vi.spyOn(pointEditorDocument, 'refusal').mockReturnValue(undefined);
  const doc = scratchAssetDocument(viewer, 'Robot gates'); disposers.push(() => doc.dispose());
  const targetAdapter: EditTarget = { available: true, persistsTo: 'asset', assetDocument: doc,
    setField() {}, unsetField() {}, async withTransaction(_label, fn) { await fn(); } };
  const runtimeTest = vi.spyOn(viewer.runtime, 'isEditorTestActive', 'get').mockReturnValue(false);
  const editor = (testRun: boolean) => {
    setActiveEditTarget(targetAdapter);
    if (testRun) expect(doc.tryLock('test-run')).not.toBeNull();
    runtimeTest.mockReturnValue(testRun);
  };
  const robotPath = registry.getPathForNode(robot.node)!, pathPath = registry.getPathForNode(path.node)!;
  const targetPath = registry.getPathForNode(target.node)!;
  const ctx: HoverMenuContext = { viewer, node: robot.node, contentNode: robot.node, nodePath: robotPath,
    nodeType: 'RobotIK', pointer: { x: 100, y: 100 }, mesh: robot.node, hitPoint: null };
  const tools = new McpRobotTools(() => viewer, { registerCommands: false });
  const mcp = async (command: string, args: object) => {
    const result = JSON.parse(await new McpCommandTools(() => viewer).webExecute(command, JSON.stringify(args)));
    if (!result.jobId) return result;
    // Path run always uses the MCP job door, including refusals before motion starts.
    const status = async () => JSON.parse(await new McpMacroTools(() => viewer).webMacroStatus(result.jobId));
    await expect.poll(async () => (await status()).state).not.toBe('running');
    return (await status()).report[0];
  };
  return { ...f, doc, editor, runtimeTest, robotPath, pathPath, targetPath, ctx, tools, mcp };
}

describe('one robot command gate for UI and MCP', () => {
  it.each(['jog', 'path', 'rail'])('uses the same tooltip and TCP command refusal during %s motion', async mode => {
    const f = await fixture(true);
    const { robotMotionRefusal } = await import('@rv-private/robotics/rv-robot-tool-tcp-provider');
    const port = await import('../src/core/engine/rv-robot-tool-tcp-port');
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
    const previous = port.robotToolTcpProvider();
    const applyRuntimeTcp = vi.fn(() => null);
    const canSelectTcp = () => robotMotionRefusal(f.robot);
    port.setRobotToolTcpProvider(Object.assign(() => null, { canSelectTcp, applyRuntimeTcp }));
    try {
      await commandRegistry.preload(['ik.robot.selectTcp']);
      expect(canSelectTcp()).toBeNull();
      if (mode === 'jog') f.robot.getAxisDrives()[0].jogForward = true;
      if (mode === 'path') f.path.PathIsActive = true;
      if (mode === 'rail') f.rail.currentSpeed = 1;
      const args = { path: f.robotPath, tcp: 'Schrauber' };
      const reason = canSelectTcp();
      // fix-2 #6: code plus the moving axis / running path, produced once in robotMotionRefusal.
      const axis = mode === 'jog' ? f.robot.getAxisDrives()[0] : f.rail;
      const cause = mode === 'path' ? `Path ${f.path.node.name} is running.` : `Axis ${axis.name || axis.node.name} is moving.`;
      expect(reason).toBe('tcp-change-in-motion: ' + cause);
      expect(commandRegistry.enabled('ik.robot.selectTcp', args, f.viewer)).toEqual({ reason });
      // The Inspector button's tooltip is the same string.
      const { tcpChoiceRefusal } = await import('../src/core/hmi/rv-robot-tool-socket-field-renderer');
      expect(tcpChoiceRefusal(port.robotToolTcpProvider()!, f.robot.node, f.registry, 'Schrauber')).toBe(reason);
      expect(await f.mcp('ik.robot.selectTcp', args)).toMatchObject({ error: reason });
      expect(applyRuntimeTcp).not.toHaveBeenCalled();
    } finally { port.setRobotToolTcpProvider(previous); vi.unstubAllGlobals(); }
  });
  it('dispatches detached editor home/goTo/Jog through the provider and keeps run/moveTcp refused', async () => {
    const f = await fixture(); f.editor(false);
    const provider: RobotPreviewPort = {
      available: robot => robot === f.robot, jog: vi.fn(), goTo: vi.fn(), stop: vi.fn(), reset: vi.fn(),
    };
    robotPreview.current = provider;
    f.viewer.setSimulationPaused('preview', true);
    expect(robotCommandRefusal('motion', f.viewer, f.robot)).toBeNull();
    expect(robotCommandRefusal('motion', f.viewer)).toBe('Start the test run to move the robot');
    const before = JSON.stringify(f.robot.getAxisDrives().map(d => d.node.userData.realvirtual.Drive));
    const starts = f.robot.getAxisDrives().map(d => d.StartPosition);
    const recorder = new MacroRecorder(), book = macroBookOf(f.doc.document);
    recorder.start(f.doc.document, book, 'Preview', { id: 'preview', name: 'Preview' });
    for (const [command, args] of [
      ['ik.robot.goTo', { robotPath: f.robotPath, home: true }],
      ['ik.robot.goTo', { robotPath: f.robotPath, targetPath: f.targetPath }],
      ['ik.robot.jog', { robotPath: f.robotPath, on: true }],
    ] as const) {
      expect(commandRegistry.enabled(command, args, f.viewer)).toBe(true);
      expect(await f.mcp(command, args)).not.toHaveProperty('error');
      const recorded = await runCommandStep({ command, args, viewer: f.viewer, registry: commandRegistry, recorder, doc: f.doc.document });
      expect(recorded.result.ok).toBe(true); expect(recorded.recorded).toBe(false);
    }
    recorder.stop(); expect(book.macros.get('Preview')!.steps).toHaveLength(0);
    expect(provider.goTo).toHaveBeenCalledTimes(4); expect(provider.jog).toHaveBeenCalledTimes(2);
    expect(await f.tools.moveRobotTcp({ path: f.robotPath })).toHaveProperty('error', 'Start the test run to move the robot');
    expect(await f.tools.runOrStopPath(f.pathPath)).toHaveProperty('error', 'Start the test run to run the path');
    expect(f.doc.document.opCount).toBe(0); expect(f.doc.document.canUndo()).toBe(false);
    expect(f.robot.getAxisDrives().map(d => d.StartPosition)).toEqual(starts);
    expect(JSON.stringify(f.robot.getAxisDrives().map(d => d.node.userData.realvirtual.Drive))).toBe(before);
    await f.mcp('ik.robot.stop', { robotPath: f.robotPath });
    expect(provider.stop).toHaveBeenCalledWith(f.robot);
    provider.available = () => false;
    expect(robotCommandRefusal('motion', f.viewer, f.robot)).toBe('Start the test run to move the robot');
  }, 180_000);
  it('requires the asset target, document test-run lock AND active runtime test', async () => {
    const f = await fixture(); f.editor(false);
    expect(isEditorTestRun(f.viewer)).toBe(false);
    f.runtimeTest.mockReturnValue(true);
    expect(isEditorTestRun(f.viewer)).toBe(false);
    const otherLock = f.doc.tryLock('save'); expect(otherLock).not.toBeNull();
    expect(isEditorTestRun(f.viewer)).toBe(false); f.doc.unlock(otherLock);
    const lock = f.doc.tryLock('test-run'); expect(lock).not.toBeNull();
    // The per-frame gate must not allocate a new lock-owner snapshot on every read.
    expect(f.doc.lockOwner).toBe(f.doc.lockOwner);
    expect(isEditorTestRun(f.viewer)).toBe(true);
    f.runtimeTest.mockReturnValue(false);
    expect(isEditorTestRun(f.viewer)).toBe(false);
    expect(robotCommandRefusal('motion', f.viewer)).toBe('Start the test run to move the robot');
    f.runtimeTest.mockReturnValue(true); setActiveEditTarget(null);
    expect(isEditorTestRun(f.viewer)).toBe(false);
    for (const kind of ['motion', 'path-run', 'teach', 'author', 'remove'] as const) {
      expect(robotCommandRefusal(kind, f.viewer)).toBeNull();
    }
    f.doc.unlock(lock);
  }, 180_000);

  it('allows home, goTo, Jog, moveTcp and path run during the editor test run', async () => {
    const f = await fixture(); f.editor(true);
    expect(getActivePersistenceTarget()).toBe('asset');
    expect(isEditorTestRun(f.viewer)).toBe(true);
    for (const kind of ['motion', 'path-run'] as const) expect(robotCommandRefusal(kind, f.viewer)).toBeNull();
    for (const [command, args] of [
      ['ik.robot.goTo', { robotPath: f.robotPath, home: true }],
      ['ik.robot.goTo', { robotPath: f.robotPath, targetPath: f.targetPath }],
      ['ik.robot.jog', { robotPath: f.robotPath, on: true }],
      ['ik.path.run', { robotPath: f.robotPath, pathPath: f.pathPath }],
    ] as const) expect(commandRegistry.enabled(command, args, f.viewer)).toBe(true);
    expect(await f.tools.moveRobotTcp({ path: f.robotPath, deltaJson: '{"position":[0,0,0]}' }))
      .toMatchObject({ applied: true });
    const controller = new AbortController(); controller.abort();
    // An already cancelled run reaches the runtime path implementation without waiting for frames.
    expect(await f.tools.runOrStopPath(f.pathPath, undefined, controller.signal)).toMatchObject({ error: 'cancelled', finished: false });
  }, 180_000);

  it('refuses teach, author and remove with the same test-run text before any write', async () => {
    const f = await fixture(); f.editor(true);
    const reason = 'Stop the test run to teach', before = JSON.stringify(f.path.node.userData.realvirtual);
    for (const kind of ['teach', 'author', 'remove'] as const) expect(robotCommandRefusal(kind, f.viewer)).toBe(reason);
    for (const [command, args] of [
      ['ik.robot.teach', { robotPath: f.robotPath, pathPath: f.pathPath }],
      ['ik.target.remove', { pathPath: f.pathPath, index: 0, keepNode: true }],
      ['ik.target.remove', { targetPath: f.targetPath }],
      ['ik.path.create', { robotPath: f.robotPath }],
      ['ik.target.add', { pathPath: f.pathPath }],
      ['ik.target.insert', { pathPath: f.pathPath, targetPath: f.targetPath, where: 'after' }],
    ] as const) {
      expect(commandRegistry.enabled(command, args, f.viewer)).toEqual({ reason });
      expect(await f.mcp(command, args)).toMatchObject({ error: reason });
    }
    expect(JSON.parse(await f.tools.addTarget(f.pathPath))).toMatchObject({ error: reason });
    // A separate saveability refusal must not hide the shared test-run rule.
    vi.mocked(pointEditorDocument.refusal).mockReturnValue('The document is locked');
    expect(commandRegistry.enabled('ik.target.remove', { pathPath: f.pathPath, index: 0, keepNode: true }, f.viewer)).toEqual({ reason });
    expect(JSON.stringify(f.path.node.userData.realvirtual)).toBe(before);
    expect(f.doc.document.opCount).toBe(0);
  }, 180_000);

  it('allows editor authoring outside a test run and gives actionable motion refusals', async () => {
    const f = await fixture(); f.editor(false);
    const expected: Record<RobotCommandKind, string | null> = {
      motion: 'Start the test run to move the robot',
      'tcp-motion': 'Start the test run to move the robot',
      'path-run': 'Start the test run to run the path',
      teach: null, remove: null, author: null,
    };
    for (const kind of Object.keys(expected) as RobotCommandKind[]) expect(robotCommandRefusal(kind, f.viewer)).toBe(expected[kind]);
    expect(await f.tools.moveRobotTcp({ path: f.robotPath })).toHaveProperty('error', expected.motion);
    expect(await f.tools.runOrStopPath(f.pathPath)).toHaveProperty('error', expected['path-run']);
    expect(commandRegistry.enabled('ik.robot.teach', { robotPath: f.robotPath, pathPath: f.pathPath }, f.viewer)).toBe(true);
    expect(await f.mcp('ik.target.add', { pathPath: f.pathPath, allowUnreachable: true })).not.toHaveProperty('error');
    expect(f.doc.document.opCount).toBe(1);
  }, 180_000);

  it('preserves planner Play requirements and allows teach while paused', async () => {
    const f = await fixture(); setActiveEditTarget(null);
    f.viewer.setSimulationPaused('gate-test', true);
    for (const [command, args] of [
      ['ik.robot.goTo', { robotPath: f.robotPath, home: true }],
      ['ik.robot.jog', { robotPath: f.robotPath, on: true }],
      ['ik.path.run', { pathPath: f.pathPath }],
    ] as const) {
      const enabled = commandRegistry.enabled(command, args, f.viewer);
      expect(enabled !== true && enabled.reason).toContain('Press Play');
    }
    expect(commandRegistry.enabled('ik.robot.teach', { robotPath: f.robotPath, pathPath: f.pathPath }, f.viewer)).toBe(true);
  }, 180_000);

  it.each([false, true])('uses the hover command refusal verbatim through MCP (test run: %s)', async testRun => {
    const f = await fixture(); f.editor(testRun);
    const menu = hoverMenuFor(f.viewer);
    const command = testRun ? 'ik.robot.teach' : 'ik.path.run';
    const entry = menu.applicable(f.ctx).find(e => e.command.id === command)!;
    expect(entry).toBeDefined();
    const args = entry.command.args(f.ctx) as object;
    const enabled = commandRegistry.enabled(entry.command.id, args, f.viewer);
    expect(enabled).toEqual({ reason: testRun ? 'Stop the test run to teach' : 'Start the test run to run the path' });
    expect(await f.mcp(entry.command.id, args)).toMatchObject({ error: enabled !== true && enabled.reason });
    if (!testRun) expect(await f.tools.runOrStopPath(f.pathPath)).toHaveProperty('error', enabled !== true && enabled.reason);
  }, 180_000);

  it('keeps a test-run Jog alive across motion and render frames, and ends it when the test stops', async () => {
    const f = await fixture(); f.editor(true);
    expect(await commandRegistry.execute('ik.robot.jog', { robotPath: f.robotPath, on: true }, { viewer: f.viewer, origin: 'ui' }))
      .toMatchObject({ ok: true });
    const session = robotJogOf(f.robot); expect(session).not.toBeNull();
    for (let frame = 0; frame < 5; frame++) {
      stepRobotManualMotions(1 / 60); validateRobotManualMotionPresence();
      expect(robotJogOf(f.robot)).toBe(session);
      expect(robotManualMotionOf(f.robot)?.kind).toBe('Jog');
    }
    f.runtimeTest.mockReturnValue(false);
    stepRobotManualMotions(1 / 60);
    expect(robotJogOf(f.robot)).toBeNull(); expect(robotManualMotionOf(f.robot)).toBeNull();
  }, 180_000);
});
