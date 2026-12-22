// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { activate } from '../src/features/web-start-layout.body';
import { nextDocumentOpenId, completeDocumentOpen, runDocumentOpen } from '../src/core/engine/rv-document-open';
import type { RVViewer } from '../src/core/rv-viewer';
import { applyFixture, deferred } from './helpers/start-layout-apply-fixture';
import { useDesktopViewport } from './helpers/compact-viewport';
useDesktopViewport();

const { applyWebStartLayout } = await import('../src/core/engine/rv-web-start-layout-apply');
const { registerPanelOpener } = await import('../src/core/hmi/panel-registry');
const { PerspectiveCamera, Vector3 } = await import('three');
const { commandRegistry } = await import('../src/core/hmi/rv-command-registry');
const { ensureCameraCommandsRegistered } = await import('../src/core/hmi/camera-commands');
const { captureWebStartLayout } = await import('../src/core/engine/rv-web-start-layout-capture');
const { SceneStore } = await import('../src/core/hmi/scene/scene-store');

afterEach(() => { vi.restoreAllMocks(); });

function observeDocumentReadiness(ready: Promise<{ openId: number }>) {
  // Capture the plugin's full continuation, including layout application.
  const then = ready.then.bind(ready);
  let handled: Promise<unknown> | undefined;
  const observed: typeof ready.then = (onfulfilled, onrejected) => {
    const pending = then(onfulfilled, onrejected);
    handled = pending;
    return pending;
  };
  vi.spyOn(ready, 'then').mockImplementation(observed);
  return () => handled;
}

it('joins delayed HMI readiness, applies once per logical open, and preserves internal reload identity', async () => {
  const f = applyFixture({ SimState: 'play' }); const hmi = deferred<{ openId: number }>();
  const handled = observeDocumentReadiness(hmi.promise);
  let opened = hmi.promise;
  let plugin: any;
  const viewer = { getPlugin: () => plugin, use(p: any) { plugin = p; p.init(viewer, { ...f.context, whenDocumentOpened: () => opened }); } } as unknown as RVViewer;
  activate(viewer); plugin.onModelLoaded();
  await Promise.resolve(); expect(f.calls).toEqual([]);
  let emitted = 0;
  emitted = completeDocumentOpen(1, 1, emitted, event => hmi.resolve(event));
  await handled(); expect(f.calls.at(-1)?.id).toBe('sim.playPause');
  const count = f.calls.length;
  expect(nextDocumentOpenId(1, true)).toBe(1);
  plugin.onModelLoaded();
  await handled(); expect(f.calls).toHaveLength(count);
  expect(completeDocumentOpen(1, 1, emitted, () => { throw new Error('Duplicate completion'); })).toBe(1);
  const next = deferred<{ openId: number }>(); opened = next.promise;
  const nextHandled = observeDocumentReadiness(next.promise);
  // The plugin context must expose the live document generation, as the real viewer does.
  plugin.init(viewer, { ...f.context, documentOpenId: 2, whenDocumentOpened: () => opened });
  f.context.documentOpenId = 2;
  plugin.onModelLoaded(); next.resolve({ openId: 2 });
  await nextHandled(); expect(f.calls.length).toBeGreaterThan(count);
  plugin.dispose();
});

it('cancels an old document while a panel feature is loading', async () => {
  const f = applyFixture({ Panels: [{ Kind: 'delayed-panel', Open: true }], SimState: 'play' });
  const gate = deferred(); f.context.panelOpenerFeatures = () => ['delayed-feature'];
  const requested = deferred();
  f.context.ensureFeature.mockImplementation(() => { requested.resolve(); return gate.promise; });
  const pending = applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
  await requested.promise; expect(f.context.ensureFeature).toHaveBeenCalled();
  f.context.documentOpenId = 2; gate.resolve();
  expect((await pending).aborted).toBe(true);
  expect(f.calls.map(c => c.id)).toEqual(['workspace.setMode']);
});

it('waits for an operator panel feature before opening its target window', async () => {
  const f = applyFixture({ Panels: [{ Kind: 'operator-panel', Open: true }], UseCamera: true });
  const gate = deferred(); let off: (() => void) | undefined;
  const requested = deferred();
  f.context.panelOpenerFeatures = () => ['operator-panels'];
  f.context.ensureFeature.mockImplementation(async () => {
    requested.resolve();
    await gate.promise;
    off = registerPanelOpener('operator-panel', { title: 'Operator panel', setOpen() {} });
  });
  try {
    const pending = applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    await requested.promise; expect(f.context.ensureFeature).toHaveBeenCalled();
    expect(f.calls.map(c => c.id)).toEqual(['workspace.setMode']);
    gate.resolve();
    expect((await pending).skipped).toEqual([]);
    expect(f.calls.map(c => c.id)).toEqual(['workspace.setMode', 'ui.panel', 'ui.panel.open', 'camera.setPose', 'group.isolate']);
  } finally { off?.(); }
});

it.each([true, false])('joins delayed editor activation with explicit intent %s before applying', async explicit => {
  const f = applyFixture();
  const gate = deferred(); const activating = deferred();
  const complete = vi.fn(); let report: unknown;
  const pending = runDocumentOpen({
    begin: () => 1, current: () => 1, editorExplicit: explicit,
    setEditorExplicit: value => { f.context.startLayoutEditorExplicit = value; },
    load: async () => {},
    handoff: async () => { activating.resolve(); await gate.promise; f.context.modes.active = 'editor'; },
    complete: id => { complete(); report = applyWebStartLayout({ viewer: f.applyContext, openId: id }); },
  });
  await activating.promise;
  expect(f.context.startLayoutEditorExplicit).toBe(explicit);
  expect(complete).not.toHaveBeenCalled(); expect(f.calls).toEqual([]);
  gate.resolve(); await pending; await report;
  expect(complete).toHaveBeenCalledOnce();
  expect(f.calls.some(c => c.id === 'workspace.setMode')).toBe(!explicit);
});

it('captures and applies perspective pose through real camera commands with zero stored ortho height', async () => {
  const f = applyFixture({ Mode: 'keep' });
  const setCameraPose = vi.fn();
  const camera = new PerspectiveCamera(); camera.position.set(1, 2, 3);
  const viewer = { currentModelRoot: f.root, documentOpenId: 1, camera,
    controls: { target: new Vector3() }, projection: 'perspective', fov: 60,
    getPlugin: () => undefined, setCameraPose } as unknown as RVViewer;
  ensureCameraCommandsRegistered();
  const captured = await captureWebStartLayout({ viewer, context: { viewer } as any, parts: ['camera'] });
  expect(captured.CameraOrthoHeight).toBe(0);
  f.root.userData.realvirtual.WebStartLayout = captured;
  const fallback = f.context.executeLayoutCommand;
  f.context.executeLayoutCommand = (id, args, signal) => id === 'camera.setPose'
    ? commandRegistry.execute(id, args, { viewer, origin: 'ui', signal }) : fallback(id, args, signal);
  const report = await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
  expect(report.skipped).toEqual([]);
  expect(report.applied).toContain('camera');
  expect(setCameraPose).toHaveBeenCalledOnce();
  expect(setCameraPose.mock.calls[0][0].toArray()).toEqual([1, 2, 3]);
  expect(setCameraPose.mock.calls[0][2].orthoHeight).toBeUndefined();
});

it('reprojects editor entry and exit without reopening or overwriting later user state', async () => {
  const f = applyFixture();
  await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
  f.state['workspace.setMode'] = { mode: 'planner' }; // subsequent user choice
  let id = 1; const complete = vi.fn();
  const viewer = { loadScene: vi.fn(async (_scene, _trust, opts) => runDocumentOpen({
    preserve: opts?.preserveDocumentOpen, context: opts?.openContext,
    begin: () => ++id, current: () => id, load: async () => {}, complete,
  })) } as unknown as RVViewer;
  const store = new SceneStore(viewer);
  const internals = store as any;
  internals._workspace = { id: 'cell', name: 'Cell', base: { kind: 'empty' } };
  vi.spyOn(internals, '_ensureBaseBytes').mockResolvedValue(new ArrayBuffer(8));
  vi.spyOn(internals, '_installBodyUrl').mockReturnValue('blob:projection');
  vi.spyOn(internals, '_adoptFromLoadedGlb').mockImplementation(() => {});
  vi.spyOn(internals, '_notify').mockImplementation(() => {});
  try {
    await store.reprojectFromBaseBytes();
    await store.reprojectFromBaseBytes();
    expect(id).toBe(1); expect(complete).not.toHaveBeenCalled();
    expect(f.state['workspace.setMode']).toEqual({ mode: 'planner' });
    expect(viewer.loadScene).toHaveBeenCalledTimes(2);
  } finally { store.dispose(); }
});
