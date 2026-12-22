// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import type { RVViewer } from '../src/core/rv-viewer';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import { SceneLoadGate } from '../src/core/engine/rv-scene-ready';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function fixture() {
  let scene = 'A';
  const ready = deferred<void>();
  const viewer = Object.assign(new EventEmitter<ViewerEvents>(), {
    sceneLoadGate: new SceneLoadGate(), whenSceneReady: vi.fn(() => ready.promise),
  });
  const features = new FeatureLoader(viewer as unknown as RVViewer);
  const activate = vi.fn(() => { delivered.push(scene); });
  const delivered: string[] = [];
  const body = deferred<{ activate: typeof activate }>();
  const load = vi.fn(() => body.promise);
  features.define({ id: 'diagnose-fixture', label: 'Fixture', origin: 'core', activation: ['scene:ready'], load });
  const loaded = () => viewer.emit('model-loaded', { result: {} as never });
  return { viewer, ready, body, features, activate, delivered, load, loaded, setScene: (value: string) => { scene = value; } };
}

describe('scene:ready activation (plan-2667 D7)', () => {
  it('loads after the first complete scene and delivers that scene during activation', async () => {
    const f = fixture();
    await Promise.resolve(); expect(f.load).not.toHaveBeenCalled();
    f.loaded(); await Promise.resolve(); expect(f.load).not.toHaveBeenCalled();
    f.ready.resolve(); await vi.waitFor(() => expect(f.load).toHaveBeenCalledTimes(1));
    expect(f.activate).not.toHaveBeenCalled();
    f.body.resolve({ activate: f.activate });
    await vi.waitFor(() => expect(f.features.isActive('diagnose-fixture')).toBe(true));
    expect(f.delivered).toEqual(['A']);
    f.loaded(); await Promise.resolve(); expect(f.activate).toHaveBeenCalledTimes(1);
  });
  it('drops a body whose load was superseded and reuses its code for the next ready scene', async () => {
    const f = fixture(); f.loaded(); f.ready.resolve();
    await vi.waitFor(() => expect(f.load).toHaveBeenCalledTimes(1));
    f.viewer.emit('model-cleared'); f.setScene('B');
    f.body.resolve({ activate: f.activate });
    await vi.waitFor(() => expect(f.features.hasActivationsInFlight()).toBe(false));
    expect(f.delivered).toEqual([]); expect(f.features.isActive('diagnose-fixture')).toBe(false);
    f.loaded();
    await vi.waitFor(() => expect(f.delivered).toEqual(['B']));
    expect(f.load).toHaveBeenCalledTimes(1);
  });
  it('invalidates an in-flight import as soon as the next tracked load starts', async () => {
    const f = fixture(); f.loaded(); f.ready.resolve();
    await vi.waitFor(() => expect(f.load).toHaveBeenCalledTimes(1));
    const work = deferred<void>(), next = f.viewer.sceneLoadGate.track(work.promise);
    f.body.resolve({ activate: f.activate });
    await vi.waitFor(() => expect(f.features.hasActivationsInFlight()).toBe(false));
    expect(f.delivered).toEqual([]);
    work.resolve(); await next;
  });
});
