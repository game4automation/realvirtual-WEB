// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket']));
import { objectToGlb } from '../src/core/import/rv-import-object';
import { setRobotToolTcpProvider } from '../src/core/engine/rv-robot-tool-tcp-port';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { loadRobot, robotTree, tcpViewer, toolUrl } from './helpers/robot-tool-tcp-viewer-fixture';

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  setRobotToolTcpProvider(null); resetProblemsForTests();
});
const findings = () => getProblems().filter(p => p.code.startsWith('tool-'));
async function fixture(ports: number) {
  const h = await tcpViewer(); cleanups.push(() => h.dispose());
  const url = await toolUrl(ports); cleanups.push(() => URL.revokeObjectURL(url));
  return { h, url };
}
function holdTool(h: Awaited<ReturnType<typeof tcpViewer>>) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  cleanups.push(() => release());
  const original = h.viewer.placements.resolveBaked.bind(h.viewer.placements);
  const held = vi.spyOn(h.viewer.placements, 'resolveBaked').mockImplementation(async (...args) => {
    await gate; return original(...args);
  });
  return { held, release };
}

describe('Commercial tool TCP whole-scene diagnosis', () => {
  it('keeps concurrent selection and authoring findings per subject and clears them together', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
    const { reportRobotToolTcpProblem, clearRobotToolTcpProblems } = await import('@rv-private/features/robot-tool-tcp.body');
    const codes = ['tool-tcp-duplicate-name', 'tool-tcp-not-on-snap', 'tool-tcp-multiple-default',
      'tool-tcp-unnamed-snap', 'tool-tcp-selection-foreign', 'tool-tcp-selection-unresolved',
      'tool-tcp-selection-disabled', 'robot-builtin-tool-no-tcp'] as const;
    for (const problem of codes) for (let i = 0; i < 2; i++)
      reportRobotToolTcpProblem({ nodePath: 'Robot', label: 'Robot', written: null, problem });
    const current = () => getProblems().filter(p => p.nodePath === 'Robot');
    expect(current().map(p => p.code).sort()).toEqual([...codes].sort());
    expect(current().find(p => p.code === 'tool-tcp-unnamed-snap')?.severity).toBe('info');
    clearRobotToolTcpProblems('Robot');
    expect(current()).toEqual([]);
  });

  it('reports an unused mounted tool on the socket and clears it when claimed', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
    const { h, url } = await fixture(1);
    const load = async (declared: boolean) => {
      const tree = robotTree(url, { declared });
      tree.getObjectByName('Socket')!.userData.realvirtual.AssetSocket.Accepts = ['robotflange'];
      await h.viewer.loadModel('unused.glb', { data: await objectToGlb(tree) });
      await h.viewer.whenSceneReady();
    };
    await load(false);
    const registry = h.viewer.registry!;
    const nodePath = registry.getPathForNode(registry.getNodeByAddress('socket', '')!);
    await vi.waitFor(() => expect(findings()).toMatchObject([{ code: 'tool-socket-unused', severity: 'info', nodePath }]));
    const id = findings()[0].id;
    await load(false);
    await vi.waitFor(() => expect(findings().map(p => p.id)).toEqual([id]));
    await load(true);
    await vi.waitFor(() => expect(findings()).toEqual([]));
  });

  it('keeps named findings per subject and retires them on model clear', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.toolSocket', 'robot.namedTcps']);
    const { h, url } = await fixture(2);
    await loadRobot(h, url);
    await vi.waitFor(() => expect(findings().map(p => p.code)).toContain('tool-tcp-ambiguous'));
    const ids = findings().map(p => p.id);
    await loadRobot(h, url);
    await vi.waitFor(() => expect(findings().map(p => p.id)).toEqual(ids));
    h.viewer.clearModel();
    expect(findings()).toEqual([]);
  });

  it('reports nothing before scene ready and reports after late socket placements settle', async () => {
    const { h, url } = await fixture(0), { held, release } = holdTool(h);
    await h.viewer.loadModel('pending.glb', { data: await objectToGlb(robotTree(url)) });
    await vi.waitFor(() => expect(held).toHaveBeenCalled());
    let ready = false;
    const settled = h.viewer.whenSceneReady().then(() => { ready = true; });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(ready).toBe(false); expect(findings()).toEqual([]);
    release(); await settled;
    await vi.waitFor(() => expect(findings()).toMatchObject([{ code: 'tool-tcp-missing', severity: 'warning' }]));
  });

  it('drops scheduled work when a newer load supersedes its generation and registry', async () => {
    const { h, url } = await fixture(0), { held, release } = holdTool(h);
    await h.viewer.loadModel('superseded.glb', { data: await objectToGlb(robotTree(url)) });
    await vi.waitFor(() => expect(held).toHaveBeenCalled());
    const generation = h.viewer.loadGeneration, registry = h.viewer.registry;
    await loadRobot(h);
    expect(h.viewer.loadGeneration).toBeGreaterThan(generation);
    expect(h.viewer.registry).not.toBe(registry);
    release(); await h.viewer.placements.whenMaterialized();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(findings()).toEqual([]);
  });

  it('clears all three codes per load and retains its hooks across reloads', async () => {
    const { h, url } = await fixture(0);
    await loadRobot(h, url);
    await vi.waitFor(() => expect(findings().map(p => p.code)).toEqual(['tool-tcp-missing']));
    const ambiguous = await toolUrl(2); cleanups.push(() => URL.revokeObjectURL(ambiguous));
    await loadRobot(h, ambiguous);
    await vi.waitFor(() => expect(findings().map(p => p.code)).toEqual(['tool-tcp-ambiguous']));
    const unresolved = robotTree();
    unresolved.userData.realvirtual.RobotIK.ToolSocket.address = '#absent';
    await h.viewer.loadModel('unresolved.glb', { data: await objectToGlb(unresolved) });
    await h.viewer.whenSceneReady();
    await vi.waitFor(() => expect(findings().map(p => p.code)).toEqual(['tool-socket-unresolved']));
    h.viewer.clearModel(); expect(findings()).toEqual([]);
    await loadRobot(h, url);
    await vi.waitFor(() => expect(findings().map(p => p.code)).toEqual(['tool-tcp-missing']));
    h.dispose(); expect(findings()).toEqual([]);
  });

  it('deactivation drops pending reports and reactivation schedules the current scene', async () => {
    const { h, url } = await fixture(0), { held, release } = holdTool(h);
    await h.viewer.loadModel('paused-report.glb', { data: await objectToGlb(robotTree(url)) });
    await vi.waitFor(() => expect(held).toHaveBeenCalled());
    const plugin = h.viewer.getPlugin('robot-tool-tcp')!;
    plugin.onDeactivate!(h.viewer);
    release(); await h.viewer.whenSceneReady();
    await new Promise(resolve => setTimeout(resolve, 30)); expect(findings()).toEqual([]);
    plugin.onActivate!(h.viewer);
    await vi.waitFor(() => expect(findings().map(p => p.code)).toEqual(['tool-tcp-missing']));
    plugin.onDeactivate!(h.viewer); expect(findings()).toEqual([]);
  });
});
