// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import ParametricValuesField from '../src/core/hmi/rv-parametric-values-editor';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { parametricStoreFor } from '../src/core/editor/rv-parametric-edit-store';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
function fixture(compact: boolean, pending = true) {
  const node = new Object3D();
  node.userData._layoutId = 'placement';
  const values = { L: 20, W: 30, Clearance: 5 };
  node.userData.realvirtual = { ParametricComponent: { ApiVersion: 1, Code: '', Values: values, Params: [
    { Name: 'L', Label: 'Length', Type: 'number', Min: 10, Max: 100, Step: 1, Default: 20 },
    { Name: 'W', Label: 'Track width', Type: 'number', Min: 10, Max: 100, Step: 1, Default: 30 },
    { Name: 'Clearance', Type: 'number', Min: 0, Max: 10, Step: 1, Default: 5 },
  ] } };
  const frames = new Set<() => void>();
  const onBeforeFrame = vi.fn((fn: () => void) => { frames.add(fn); return () => frames.delete(fn); });
  const viewer = { currentModelRoot: node, getPlugin: () => undefined, onBeforeFrame, on: () => () => {},
    runtime: { state: 'paused' }, simTime: 1,
    registry: { getNode: () => node, getAddressForNode: () => 'placement#family' },
  } as unknown as RVViewer;
  const store = parametricStoreFor(viewer, node);
  if (pending) store.update({ draft: { ...values, L: 25 }, pending: true });
  render(<ParametricValuesField viewer={viewer} nodePath="Family" fieldName="Values" componentType="ParametricComponent"
    signalStore={null} value={values} maxParams={compact ? 4 : undefined} />);
  return { viewer, store, onBeforeFrame, frame: () => act(() => { for (const fn of frames) fn(); }) };
}

/** The scrub label of the row that holds `input`; synthetic pointer events establish no capture. */
function scrubLabelOf(input: HTMLElement): HTMLElement {
  const label = input.closest('[data-state]')!.querySelector<HTMLElement>('[data-testid="rv-scrub-label"]')!;
  vi.spyOn(label, 'setPointerCapture').mockImplementation(() => {});
  vi.spyOn(label, 'releasePointerCapture').mockImplementation(() => {});
  return label;
}

describe.each([false, true])('Stop & apply (compact: %s)', compact => {
  it('dispatches the toolbar command once and removes pending UI on store completion', async () => {
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: {} });
    const { viewer, store } = fixture(compact);
    const button = await screen.findByRole('button', { name: 'Stop & apply' });
    const notice = screen.getByText(/Waiting for simulation to stop/);
    expect(notice.getAttribute('aria-live')).toBe('polite');
    expect(notice.textContent).toContain('Requested: 25; scene: 20');
    expect(screen.getAllByText(/Waiting for simulation to stop/)).toHaveLength(1);
    expect(document.querySelectorAll('[data-state="pending"]')).toHaveLength(1);
    expect(screen.getByRole('textbox', { name: /Track width/ }).closest('[data-state]')?.getAttribute('data-state')).toBe('default');
    expect(screen.getByRole('textbox', { name: /Clearance/ }).closest('[data-state]')?.getAttribute('data-state')).toBe('default');
    expect(screen.queryByText('Applied when the simulation stops')).toBeNull();
    fireEvent.click(button);
    await waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    // Stop = pause first (a reset alone keeps a running simulation running), then reset.
    expect(execute.mock.calls.map((c) => [c[0], c[1]])).toEqual([['sim.playPause', { paused: true }], ['sim.reset', {}]]);
    expect(execute.mock.calls.every((c) => c[2]?.origin === 'ui' && c[2]?.viewer === viewer)).toBe(true);
    // Completion comes from the existing deferred queue, through its store subscription.
    act(() => store.settle({ status: 'applied' }, { L: 25 }));
    expect(screen.queryByRole('button', { name: /Stop & apply/ })).toBeNull();
    expect(screen.queryByText(/Waiting for simulation to stop/)).toBeNull();
  });

  it('shares one stop action for several pending rows and removes it when requested values match the scene', async () => {
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: {} });
    const { viewer, store } = fixture(compact);
    await screen.findByRole('button', { name: 'Stop & apply' });
    act(() => store.update({ draft: { ...store.getSnapshot().draft, W: 35 } }));
    expect(screen.getAllByText(/Waiting for simulation to stop/)).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Stop & apply' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Stop & apply' }));
    await waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    // Stop = pause first (a reset alone keeps a running simulation running), then reset.
    expect(execute.mock.calls.map((c) => [c[0], c[1]])).toEqual([['sim.playPause', { paused: true }], ['sim.reset', {}]]);
    expect(execute.mock.calls.every((c) => c[2]?.origin === 'ui' && c[2]?.viewer === viewer)).toBe(true);

    act(() => store.update({ sceneValues: { ...store.getSnapshot().sceneValues, L: 25 } }));
    expect(screen.getAllByText(/Waiting for simulation to stop/)).toHaveLength(1);
    expect(screen.getByText(/Requested: 35; scene: 30/)).toBeTruthy();
    expect(screen.queryByText(/Requested: 25/)).toBeNull();

    // Rendering uses the latest store values, including changes back to the scene.
    act(() => store.update({ draft: { ...store.getSnapshot().sceneValues } }));
    expect(store.getSnapshot().pending).toBe(true);
    expect(screen.queryByText(/Waiting for simulation to stop/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop & apply' })).toBeNull();
  });

  it.each([
    { runtime: 'paused', pending: false }, { runtime: 'paused', pending: true },
    { runtime: 'running', pending: false }, { runtime: 'running', pending: true },
  ])('follows a 12-step pointer drag while $runtime (already pending: $pending), then defers one edit on release', async ({ runtime, pending }) => {
    const f = fixture(compact, pending);
    Object.assign(f.viewer.runtime, { state: runtime });
    const execute = vi.spyOn(commandRegistry, 'execute').mockImplementation(async (_id, args) => {
      const patch = JSON.parse((args as { values: string }).values);
      const result = await f.store.request(patch, () => true, async () => ({ status: 'deferred' }), () => ({ status: 'superseded' }));
      return { ok: true, value: result };
    });
    const input = await screen.findByRole('textbox', { name: /Length/ }) as HTMLInputElement;
    const label = scrubLabelOf(input);
    const before = f.store.getSnapshot();
    const start = Number(input.value);
    // One unit per pixel (range 90 over 300 px is slower than the step).
    fireEvent.pointerDown(label, { pointerId: 1, clientX: 0, button: 0 });
    for (let i = 1; i <= 12; i++) {
      const value = Math.round(start + (64 - start) * i / 12);
      fireEvent.pointerMove(label, { pointerId: 1, clientX: value - start });
      f.frame();
      expect(input.value).toBe(String(value));
      expect(f.store.getSnapshot()).toBe(before);
      expect(execute).not.toHaveBeenCalled();
    }
    // No invalid geometry preview is started or allowed to reset the local draft.
    expect(f.onBeforeFrame).not.toHaveBeenCalled();
    fireEvent.pointerUp(label, { pointerId: 1, clientX: 64 - start });
    await waitFor(() => expect(f.store.getSnapshot()).toMatchObject({
      pending: true, busy: false, draft: { L: 64, W: 30, Clearance: 5 }, sceneValues: { L: 20, W: 30, Clearance: 5 },
    }));
    expect(execute).toHaveBeenCalledExactlyOnceWith('layout.setParams',
      { id: 'placement', values: JSON.stringify({ L: 64 }), family: null }, { origin: 'ui', viewer: f.viewer });
    expect(input.value).toBe('64');
    expect(screen.getAllByText(/Waiting for simulation to stop/)).toHaveLength(1);
    expect(screen.getByText(/Requested: 64; scene: 20/)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Stop & apply' })).toHaveLength(1);
  });

  it('Escape discards a local drag while paused and preserves the previously pending request', async () => {
    const f = fixture(compact);
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: {} });
    const input = await screen.findByRole('textbox', { name: /Length/ }) as HTMLInputElement;
    const label = scrubLabelOf(input);
    const before = f.store.getSnapshot();
    fireEvent.pointerDown(label, { pointerId: 1, clientX: 0, button: 0 });
    fireEvent.pointerMove(label, { pointerId: 1, clientX: 39 }); // pending draft 25 + 39
    expect(input.value).toBe('64');
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.pointerUp(label, { pointerId: 1, clientX: 39 });
    expect((screen.getByRole('textbox', { name: /Length/ }) as HTMLInputElement).value).toBe('25');
    expect(f.store.getSnapshot()).toBe(before);
    expect(execute).not.toHaveBeenCalled();
    expect(f.onBeforeFrame).not.toHaveBeenCalled();
    expect(screen.getByText(/Requested: 25; scene: 20/)).toBeTruthy();
  });

  it('replaces pending UI with a deferred rebuild failure', async () => {
    const { store } = fixture(compact);
    await screen.findByRole('button', { name: /Stop & apply/ });
    act(() => store.settle({ status: 'failed', error: { message: 'Rebuild failed' } }, { L: 25 }));
    expect(screen.getByRole('alert').textContent).toBe('Rebuild failed');
    expect(screen.queryByRole('button', { name: /Stop & apply/ })).toBeNull();
    expect(screen.queryByText(/Waiting for simulation to stop/)).toBeNull();
  });

  it.each(['refused', 'thrown'])('shows a %s stop command error and hides the action', async mode => {
    const execute = vi.spyOn(commandRegistry, 'execute');
    if (mode === 'refused') execute.mockResolvedValue({ ok: false, kind: 'unavailable', reason: 'Cannot stop' });
    else execute.mockRejectedValue(new Error('Cannot stop'));
    fixture(compact);
    fireEvent.click(await screen.findByRole('button', { name: /Stop & apply/ }));
    expect((await screen.findByRole('alert')).textContent).toBe('Cannot stop');
    expect(screen.queryByRole('button', { name: /Stop & apply/ })).toBeNull();
    expect(screen.queryByText(/Waiting for simulation to stop/)).toBeNull();
    // A refused/thrown pause stops before the reset.
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0]).toBe('sim.playPause');
  });

  it('a refused reset after a successful pause is shown and hides the action', async () => {
    const execute = vi.spyOn(commandRegistry, 'execute').mockImplementation(async (id) =>
      id === 'sim.reset' ? { ok: false, kind: 'unavailable', reason: 'Cannot reset' } : { ok: true, value: {} });
    fixture(compact);
    fireEvent.click(await screen.findByRole('button', { name: /Stop & apply/ }));
    expect((await screen.findByRole('alert')).textContent).toBe('Cannot reset');
    expect(execute.mock.calls.map((c) => c[0])).toEqual(['sim.playPause', 'sim.reset']);
    expect(screen.queryByRole('button', { name: /Stop & apply/ })).toBeNull();
  });
});
