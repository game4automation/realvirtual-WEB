// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { installViewerService, viewerServiceState } from '../src/core/viewer-service';
import { viewerService } from '../src/core/hmi/usage-gate';
import { adoptConnectDocumentLease, configureDocumentLease, resetConnectDocumentLease, revokeConnectDocumentLease } from '../src/core/hmi/connect-document-lease';
import { configureConnectWriteSeat, resetConnectWriteSeat, updateConnectWriteSeat } from '../src/core/hmi/connect-write-seat';
import { reportPluginBinding, reportPluginLoaded, resetPluginBindingStateForTests } from '../src/core/rv-plugin-binding-state';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { documentBase, setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { installServiceStartTarget } from '../src/core/hmi/connect-service-target';
import { setServiceDocumentCheck } from '../src/core/hmi/connect-state';
import { getProjectStore } from '../src/core/project/project-store';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';

/** The attested start of a service tab for project `p` (launch URL `?project=p[&doc=…]`), project open. */
async function startServiceProject(doc: string): Promise<void> {
  const root = new FakeDir('P');
  root.seedText('project.json', JSON.stringify({ schemaVersion: 2, id: 'p', name: 'p', documents: [
    { id: 'cell', path: 'cell.glb', name: 'Cell' }, { id: 'other', path: 'other.glb', name: 'Other' }] }));
  root.seedBytes('cell.glb', new TextEncoder().encode('glb'));
  root.seedBytes('other.glb', new TextEncoder().encode('glb'));
  viewerService.project = 'p';
  installServiceStartTarget(doc);
  expect(await getProjectStore().openProjectFolder(asDirHandle(root))).toBe(true);
}

const documentKey = { projectId: 'p', documentId: 'cell' };
const makeViewer = () => ({
  currentModelRoot: {}, sceneLoadGate: { loading: false }, placements: { state: 'idle' },
  simTime: 42, isSimulationPaused: false,
  loop: { clockStatus: { executedStepsPerSecond: 60, renderingMode: 'off' }, isRunning: true, integrationEnabled: true },
});
let dispose: (() => void) | undefined;
beforeEach(() => {
  Object.assign(viewerService, { sessionId: 'session', trustProjectCode: false, attempted: true });
  resetPluginBindingStateForTests();
  configureDocumentLease(true);
  adoptConnectDocumentLease('lease', documentKey, documentKey);
});
afterEach(async () => {
  dispose?.(); dispose = undefined;
  setOpenDocumentBase(null);
  setServiceDocumentCheck(null);
  await getProjectStore().closeProject();
  window.history.replaceState(null, '', '/');
  resetConnectDocumentLease(); resetPluginBindingStateForTests();
  Object.assign(viewerService, { sessionId: '', trustProjectCode: false, attempted: false, project: '' });
  vi.restoreAllMocks(); vi.useRealTimers();
});

describe('viewer service state and internal commands', () => {
  it('reports exactly the agreed fields from the clock and the lease', () => {
    expect(viewerServiceState(makeViewer() as unknown as RVViewer)).toEqual({
      type: 'service-state', ready: true, modelLoaded: true, simTime: 42,
      executedStepsPerSecond: 60, renderingMode: 'off', ownsDocument: true, reason: null, loopPace: null,
    });
  });

  it.each([
    [0, 0], [0.99849, 0.998], [0.99851, 0.999], [10, 10],
    [NaN, null], [Infinity, null], [-Infinity, null], [Number.MAX_VALUE, null],
  ] as const)('reports fresh load-meter loopPace %s as %s', (loopPace, expected) => {
    vi.spyOn(performance, 'now').mockReturnValue(2000);
    const viewer = { ...makeViewer(), simLoad: { active: true, sampleAtMs: 2000, loopPace } };
    expect(viewerServiceState(viewer as unknown as RVViewer).loopPace).toBe(expected);
  });

  it.each([
    [0, true, 'continuous', 0.998], [999, true, 'continuous', 0.998],
    [1000, true, 'continuous', null], [1001, true, 'continuous', null],
    [-1, true, 'continuous', null], [NaN, true, 'continuous', null],
    [0, false, 'continuous', null], [0, true, 'des', null],
  ] as const)('reports loopPace with sample age %s, active %s and kernel %s as %s', (age, active, mode, expected) => {
    vi.spyOn(performance, 'now').mockReturnValue(2000);
    const viewer = { ...makeViewer(), simulationKernel: { mode },
      simLoad: { active, sampleAtMs: 2000 - age, loopPace: 0.998 } };
    expect(viewerServiceState(viewer as unknown as RVViewer).loopPace).toBe(expected);
  });

  it('is not ready when the requested project is not the open one (unknown id falls back to the default model)', () => {
    viewerService.project = 'no-such-project';
    expect(viewerServiceState(makeViewer() as unknown as RVViewer)).toMatchObject({ ready: false, reason: 'project not loadable' });
  });

  it('requires completed scene loading, running simulation, code and ownership', () => {
    const v = makeViewer();
    const state = () => viewerServiceState(v as unknown as RVViewer);
    v.sceneLoadGate.loading = true;
    expect(state()).toMatchObject({ ready: false, modelLoaded: false, reason: 'loading' });
    v.sceneLoadGate.loading = false;
    reportPluginBinding('plugins/index.ts');
    expect(state()).toMatchObject({ ready: false, reason: 'project code not trusted' });
    viewerService.trustProjectCode = true;
    expect(state()).toMatchObject({ ready: false, reason: 'project code not loaded' });
    reportPluginLoaded('plugins/index.ts', 'runtime');
    expect(state().ready).toBe(true);
    v.isSimulationPaused = true;
    expect(state()).toMatchObject({ ready: false, reason: 'paused' });
    v.isSimulationPaused = false; v.loop.isRunning = false;
    expect(state().ready).toBe(false);
    v.loop.isRunning = true; v.loop.integrationEnabled = false;
    expect(state().ready).toBe(false);
    v.loop.integrationEnabled = true;
    revokeConnectDocumentLease();
    expect(state()).toMatchObject({ ready: false, ownsDocument: false });
  });

  it('owns the document of a project-scoped gateway without a lease, but never an unsupported one', async () => {
    resetConnectDocumentLease();
    expect(viewerServiceState(makeViewer() as unknown as RVViewer)).toMatchObject({ ready: false, ownsDocument: false, reason: 'document not owned' });
    configureDocumentLease(true, true);
    // plan-2687 F5: no seat support alone no longer owns it; the requested document must be open.
    expect(viewerServiceState(makeViewer() as unknown as RVViewer)).toMatchObject({ ready: false, ownsDocument: false, reason: 'document not owned' });
    await startServiceProject('cell');
    setOpenDocumentBase(documentBase('other', 'Other'));
    expect(viewerServiceState(makeViewer() as unknown as RVViewer)).toMatchObject({ ready: false, ownsDocument: false });
    // The URL is never evidence (fix round 1, finding 5): naming `other` later changes nothing.
    window.history.replaceState(null, '', '/?doc=other');
    expect(viewerServiceState(makeViewer() as unknown as RVViewer)).toMatchObject({ ready: false, ownsDocument: false });
    setOpenDocumentBase(documentBase('cell', 'Cell'));
    expect(viewerServiceState(makeViewer() as unknown as RVViewer)).toMatchObject({ ready: true, ownsDocument: true, reason: null });
    configureConnectWriteSeat();
    expect(viewerServiceState(makeViewer() as unknown as RVViewer)).toMatchObject({ ready: false, reason: 'document not owned' });
    updateConnectWriteSeat({ type: 'write_seat', max: 1, used: 1, mine: true, generation: 1 });
    expect(viewerServiceState(makeViewer() as unknown as RVViewer)).toMatchObject({ ready: true, ownsDocument: true });
    resetConnectWriteSeat();
  });

  it('project-scoped without the seat is not owned, even with its document open (plan-2687 F5)', async () => {
    resetConnectDocumentLease();
    configureDocumentLease(true, true);
    await startServiceProject('cell');
    setOpenDocumentBase(documentBase('cell', 'Cell'));
    configureConnectWriteSeat();
    updateConnectWriteSeat({ type: 'write_seat', max: 1, used: 1, mine: false, generation: 1 });
    expect(viewerServiceState(makeViewer() as unknown as RVViewer)).toMatchObject({ ready: false, ownsDocument: false, reason: 'document not owned' });
    resetConnectWriteSeat();
  });

  it('sends every 2 seconds only while attested, and releases handlers and timers', () => {
    vi.useFakeTimers();
    const sendServiceState = vi.fn(() => true);
    const remove = vi.fn();
    const registerInternalTool = vi.fn(() => remove);
    dispose = installViewerService({ sendServiceState, registerInternalTool }, makeViewer() as unknown as RVViewer);
    vi.advanceTimersByTime(1999); expect(sendServiceState).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); expect(sendServiceState).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(4000); expect(sendServiceState).toHaveBeenCalledTimes(3);
    viewerService.sessionId = '';
    vi.advanceTimersByTime(2000); expect(sendServiceState).toHaveBeenCalledTimes(3);
    dispose(); dispose = undefined;
    expect(remove).toHaveBeenCalledTimes(4); // state, tests, sim, rendering
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses the registry for reset, pause, resume and rendering and propagates refusals', async () => {
    const handlers = new Map<string, (args: Record<string, unknown>) => unknown>();
    const channel = { sendServiceState: vi.fn(() => true), registerInternalTool: (name: string, handler: (args: Record<string, unknown>) => unknown) => {
      handlers.set(name, handler); return () => { handlers.delete(name); };
    } };
    const viewer = makeViewer() as unknown as RVViewer;
    dispose = installViewerService(channel, viewer);
    expect([...handlers.keys()]).toEqual(['service.state', 'service.tests', 'service.sim', 'service.rendering']);
    expect(handlers.get('service.state')!({})).toMatchObject({ ready: true });
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: {} });
    for (const action of ['reset', 'pause', 'resume']) await handlers.get('service.sim')!({ action });
    await handlers.get('service.rendering')!({ mode: 'reduced' });
    expect(execute.mock.calls.map(([id, args]) => [id, args])).toEqual([
      ['sim.reset', {}], ['sim.playPause', { paused: true }], ['sim.playPause', { paused: false }],
      ['sim.rendering.set', { mode: 'reduced' }],
    ]);
    execute.mockResolvedValue({ ok: false, kind: 'disabled', reason: 'lease refused' });
    await expect(handlers.get('service.sim')!({ action: 'resume' })).rejects.toThrow('lease refused');
    expect(() => handlers.get('service.sim')!({ action: 'other', command: 'editor.delete' })).toThrow('action must be');
    expect(execute).toHaveBeenCalledTimes(5);
  });

  it('registers and sends nothing without attestation', () => {
    vi.useFakeTimers(); viewerService.sessionId = '';
    const channel = { sendServiceState: vi.fn(() => true), registerInternalTool: vi.fn() };
    dispose = installViewerService(channel, makeViewer() as unknown as RVViewer);
    vi.advanceTimersByTime(6000);
    expect(channel.sendServiceState).not.toHaveBeenCalled();
    expect(channel.registerInternalTool).not.toHaveBeenCalled();
    expect(viewerServiceState(makeViewer() as unknown as RVViewer)).toMatchObject({ ready: false, reason: 'terms not confirmed' });
  });
});
