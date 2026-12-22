// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { RVEmbedViewer } from '../src/embed/rv-embed-viewer';
import { registerEmbedExtension, type RVEmbedExtensionContext } from '../src/embed/rv-embed-extensions';
import { plainBytes } from './helpers/nested-placement-fixture';
const cleanup: (() => void)[] = [];
afterEach(() => { cleanup.reverse().forEach(f => f()); cleanup.length = 0; vi.restoreAllMocks(); });
it('orders hooks, isolates failures and clears/disposes once', async () => {
  const events: string[] = [];
  let context!: RVEmbedExtensionContext;
  cleanup.push(registerEmbedExtension(() => ({
    onBeforeModelLoad: () => { events.push('before'); },
    onModelLoaded: c => { context = c; events.push('loaded'); },
    onFixedUpdate: () => { events.push('PRE'); },
    onFixedUpdateSim: () => { events.push('SIM'); },
    onFixedUpdatePost: () => { events.push('POST'); },
    onModelCleared: () => { events.push('clear'); }, dispose: () => { events.push('dispose'); },
  })));
  cleanup.push(registerEmbedExtension(() => ({ onModelLoaded: () => { throw Error('fixture'); } })));
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const viewer = new RVEmbedViewer(); cleanup.push(() => viewer.dispose());
  await viewer.loadModel('extensions.glb', await plainBytes());
  expect(events).toEqual(['before', 'loaded']); expect(context.isStale()).toBe(false);
  const runner = (viewer as unknown as { runner: { earlyTick(dt: number): void; tick(dt: number): void; lateTick(dt: number): void } }).runner;
  for (const method of ['earlyTick', 'tick', 'lateTick'] as const) {
    const original = runner[method].bind(runner);
    vi.spyOn(runner, method).mockImplementation(dt => { events.push(method); original(dt); });
  }
  viewer.setPaused('document-hidden', false); viewer.step(1 / 60, { render: false });
  expect(events.slice(-6)).toEqual(['earlyTick', 'PRE', 'tick', 'SIM', 'lateTick', 'POST']); expect(warning).toHaveBeenCalled();
  viewer.dispose(); expect(context.isStale()).toBe(true);
  expect(events.slice(-2)).toEqual(['clear', 'dispose']);
});
it('marks async initialization stale on dispose and suppresses ticks', async () => {
  let context!: RVEmbedExtensionContext; let release!: () => void;
  const tick = vi.fn();
  cleanup.push(registerEmbedExtension(() => ({ onModelLoaded: async c => {
    context = c; await new Promise<void>(resolve => { release = resolve; });
  }, onFixedUpdate: tick })));
  const viewer = new RVEmbedViewer(); cleanup.push(() => viewer.dispose());
  const pending = viewer.loadModel('async.glb', await plainBytes());
  await vi.waitFor(() => expect(context).toBeDefined());
  viewer.step(1 / 60, { render: false }); expect(tick).not.toHaveBeenCalled();
  viewer.dispose(); expect(context.isStale()).toBe(true); expect(context.signal.aborted).toBe(true); release();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
});


it.each(['dispose', 'replace'] as const)('stops reentrant dispatch after %s', async action => {
  const bytes = await plainBytes();
  let first = true, next: Promise<unknown> | undefined;
  let viewer!: RVEmbedViewer;
  const b = vi.fn();
  cleanup.push(registerEmbedExtension(() => ({ onModelLoaded: () => {
    if (!first) return;
    first = false;
    if (action === 'dispose') viewer.dispose();
    else next = viewer.loadModel('replacement.glb', bytes);
  } })));
  cleanup.push(registerEmbedExtension(() => ({ onModelLoaded: b })));
  viewer = new RVEmbedViewer(); cleanup.push(() => viewer.dispose());
  await expect(viewer.loadModel('original.glb', bytes)).rejects.toMatchObject({ name: 'AbortError' });
  if (next) await next;
  expect(b).toHaveBeenCalledTimes(action === 'dispose' ? 0 : 1);
});

it('releases the manager queue when disposed during a hanging extension', async () => {
  const { RVEmbedManager } = await import('../src/embed/rv-embed-manager');
  const manager = new RVEmbedManager();
  let entered = false;
  cleanup.push(registerEmbedExtension(() => ({ onModelLoaded: () => {
    if (entered) return;
    entered = true;
    return new Promise<void>(() => {});
  } })));
  const host = () => ({ setManagedSimulationActive() {}, setManagedScrollMode() {},
    suspendManagedContext: () => false, resumeManagedContext: () => false, isManagedContextSuspended: () => false });
  const a = host(), b = host(), controller = new AbortController();
  cleanup.push(() => controller.abort());
  manager.register(a, controller.signal); manager.register(b, controller.signal);
  const v1 = new RVEmbedViewer(), v2 = new RVEmbedViewer();
  cleanup.push(() => v1.dispose(), () => v2.dispose());
  const bytes = await plainBytes();
  const pending = manager.enqueueLoad(a, () => v1.loadModel('hang.glb', bytes));
  const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  await vi.waitFor(() => expect(entered).toBe(true));
  const second = manager.enqueueLoad(b, () => v2.loadModel('next.glb', bytes));
  v1.dispose(); await rejected; await second;
  expect(manager.state.activeLoads).toBe(0);
});
