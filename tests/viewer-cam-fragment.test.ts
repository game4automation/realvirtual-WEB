// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { applyCameraFragmentAfterArrival } from '../src/boot/rv-viewer-cam-fragment';

it('applies cam only after scene, layout camera and entry preset/arrival finish', async () => {
  const calls: string[] = [];
  let ready!: () => void, layout!: () => void, arrive!: () => void;
  const host = {
    whenSceneReady: () => new Promise<void>(resolve => { ready = resolve; }),
    getPlugin: () => ({ whenApplied: () => new Promise<void>(resolve => { calls.push('layout'); layout = resolve; }) }),
    setCameraPose: vi.fn(() => { calls.push('cam'); }),
  };
  const task = applyCameraFragmentAfterArrival(host, '#cam=1,2,3,4,5,6', () => new Promise<void>(resolve => {
    calls.push('arrival'); arrive = resolve;
  }));
  expect(host.setCameraPose).not.toHaveBeenCalled();
  ready(); await Promise.resolve(); expect(calls).toEqual(['layout']);
  layout(); await Promise.resolve(); expect(calls).toEqual(['layout', 'arrival']);
  arrive(); await task;
  expect(calls).toEqual(['layout', 'arrival', 'cam']);
  const [pos, target, options] = host.setCameraPose.mock.calls[0] as unknown as [import('three').Vector3, import('three').Vector3, { duration: number }];
  expect(pos.toArray()).toEqual([1, 2, 3]); expect(target.toArray()).toEqual([4, 5, 6]); expect(options).toEqual({ duration: 0 });
});

it('ignores missing, malformed and non-finite poses, logging invalid input', async () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const host = { whenSceneReady: async () => {}, getPlugin: () => undefined, setCameraPose: vi.fn() };
  try {
    for (const hash of ['', '#other=1', '#cam=', '#cam=1,2,3', '#cam=1,2,,4,5,6', '#cam=1,2,3,4,5,Infinity', '#cam=NaN,2,3,4,5,6']) {
      await applyCameraFragmentAfterArrival(host, hash, async () => {});
    }
    expect(host.setCameraPose).not.toHaveBeenCalled(); expect(info).toHaveBeenCalledTimes(5);
  } finally { info.mockRestore(); }
});

it('runs arrival immediately without cam even if layout never finishes', async () => {
  const whenApplied = vi.fn(() => new Promise<void>(() => {}));
  const host = {
    whenSceneReady: vi.fn(() => new Promise<void>(() => {})),
    getPlugin: vi.fn(() => ({ whenApplied })),
    setCameraPose: vi.fn(),
  };
  const arrival = vi.fn(async () => {});
  const task = applyCameraFragmentAfterArrival(host, '#other=1', arrival);
  expect(arrival).toHaveBeenCalledOnce();
  expect(host.whenSceneReady).not.toHaveBeenCalled();
  expect(whenApplied).not.toHaveBeenCalled();
  await task;
  expect(host.setCameraPose).not.toHaveBeenCalled();
});

it('continues with arrival and cam when layout fails', async () => {
  const calls: string[] = [];
  const host = {
    whenSceneReady: async () => {},
    getPlugin: () => ({ whenApplied: async () => { throw new Error('layout failed'); } }),
    setCameraPose: vi.fn(() => { calls.push('cam'); }),
  };
  await applyCameraFragmentAfterArrival(host, '#cam=1,2,3,4,5,6', async () => { calls.push('arrival'); });
  expect(calls).toEqual(['arrival', 'cam']);
});


it.each(['scene', 'layout', 'arrival'])('abandons cam after a model change during %s', async phase => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const host = { loadGeneration: 1, documentOpenId: 1,
    whenSceneReady: () => phase === 'scene' ? gate : Promise.resolve(),
    getPlugin: () => ({ whenApplied: () => phase === 'layout' ? gate : Promise.resolve() }),
    setCameraPose: vi.fn() };
  const task = applyCameraFragmentAfterArrival(host, '#cam=1,2,3,4,5,6', () => phase === 'arrival' ? gate : Promise.resolve());
  await Promise.resolve(); await Promise.resolve();
  host.loadGeneration++; host.documentOpenId++; release(); await task;
  expect(host.setCameraPose).not.toHaveBeenCalled();
});
