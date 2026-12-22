// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { applyWebStartLayout } from '../src/core/engine/rv-web-start-layout-apply';
import { applyFixture, deferred } from './helpers/start-layout-apply-fixture';
import { useDesktopViewport } from './helpers/compact-viewport';
useDesktopViewport();

describe('start layout application', () => {
  it('a model without groups: clearing the isolation is no finding, a named isolation still is', async () => {
    const noGroups = (f: ReturnType<typeof applyFixture>) => {
      const run = f.context.executeLayoutCommand;
      f.context.executeLayoutCommand = (id: string, args: unknown, signal?: AbortSignal) => id === 'group.isolate'
        ? Promise.resolve({ ok: false, reason: 'No group registry' } as never) : run(id, args, signal);
    };
    const empty = applyFixture({ GroupIsolation: '' }); noGroups(empty);
    expect((await applyWebStartLayout({ viewer: empty.applyContext, openId: 1 })).skipped).toEqual([]);
    const named = applyFixture({ GroupIsolation: 'Cell' }); noGroups(named);
    expect((await applyWebStartLayout({ viewer: named.applyContext, openId: 1 })).skipped)
      .toEqual([{ what: 'group.isolate', reason: 'No group registry' }]);
  });
  it('orders mode, windows, camera, visibility and simulation without editing authored data', async () => {
    const f = applyFixture({ Panels: [{ Kind: 'problems', Open: true, X: 0, Y: 0, W: 300, H: 200 }],
      UseCamera: true, CameraPosition: { x: 1000, y: 2000, z: 3000 }, CameraTarget: { x: 0, y: 0, z: 0 }, SimState: 'play' });
    const before = JSON.stringify(f.root.userData);
    const report = await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    expect(report.skipped).toEqual([]);
    expect(f.calls.map(c => c.id)).toEqual(['workspace.setMode', 'ui.panel', 'ui.panel.open', 'camera.setPose', 'group.isolate', 'sim.playPause']);
    expect(f.calls.at(-1)?.args).toEqual({ paused: false });
    expect(f.calls.some(c => c.id === 'sim.reset')).toBe(false);
    expect(JSON.stringify(f.root.userData)).toBe(before);
  });
  it('skips explicit editor but replaces inherited editor mode', async () => {
    const f = applyFixture(); f.context.modes.active = 'editor'; f.context.startLayoutEditorExplicit = true;
    await applyWebStartLayout({ viewer: f.applyContext, openId: 1 }); expect(f.calls).toEqual([]);
    f.context.startLayoutEditorExplicit = false;
    await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    expect(f.calls[0].args).toEqual({ mode: 'commissioning' });
  });
  it('ignores a layout on a placed node', async () => {
    const f = applyFixture();
    await applyWebStartLayout({ viewer: f.applyContext, openId: 1, path: 'Cell/Placement/Layout' });
    expect(f.calls).toEqual([]);
  });
  it('stops commands when the document changes during an await', async () => {
    const f = applyFixture({ SimState: 'play' }); const gate = deferred();
    f.setBefore(() => gate.promise);
    const pending = applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    f.context.documentOpenId = 2; gate.resolve();
    expect((await pending).aborted).toBe(true);
    expect(f.calls.map(c => c.id)).toEqual(['workspace.setMode']);
  });
});

it('does not write IndexedDB, file handles, or document history while applying', async () => {
  const { vi } = await import('vitest');
  const { startLayoutFixture } = await import('./helpers/start-layout-fixture');
  const { doc, owner } = await startLayoutFixture();
  const f = applyFixture(); f.context.documentRoot = () => owner;
  const before = structuredClone(owner.userData.realvirtual);
  const spies: { mockRestore(): void }[] = [];
  const writes: string[] = [];
  for (const method of ['put', 'add', 'delete'] as const) {
    const original = IDBObjectStore.prototype[method];
    spies.push(vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function(this: IDBObjectStore, ...args: any[]) {
      writes.push(method); return (original as (...values: any[]) => IDBRequest).apply(this, args);
    } as never));
  }
  const proto = (globalThis as any).FileSystemFileHandle?.prototype;
  if (proto?.createWritable) spies.push(vi.spyOn(proto, 'createWritable').mockImplementation(() => {
    writes.push('file.createWritable'); throw new Error('Unexpected file write');
  }));
  try {
    await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    expect(owner.userData.realvirtual).toEqual(before);
    expect(doc.ops).toHaveLength(0); expect(writes).toEqual([]);
  } finally { spies.forEach(s => s.mockRestore()); doc.dispose(); }
});

describe('camera arguments', () => {
  const POSE = { UseCamera: true, CameraPosition: { x: 1, y: 2, z: 3 }, CameraTarget: { x: 0, y: 0, z: 0 } };
  const pose = async (config: Record<string, unknown>) => {
    const f = applyFixture({ ...POSE, ...config });
    const report = await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    return { report, args: f.calls.find(c => c.id === 'camera.setPose')?.args };
  };
  it('sends neither orthoHeight nor fov for a perspective camera with 0 = keep', async () => {
    const { report, args } = await pose({ CameraProjection: 'perspective', CameraFov: 0, CameraOrthoHeight: 0 });
    expect(report.skipped).toEqual([]);
    expect(args).not.toHaveProperty('orthoHeight'); expect(args).not.toHaveProperty('fov');
  });
  it('never sends an orthoHeight for a perspective camera, even when one is stored', async () => {
    const { args } = await pose({ CameraProjection: 'perspective', CameraFov: 40, CameraOrthoHeight: 1500 });
    expect(args).not.toHaveProperty('orthoHeight'); expect(args.fov).toBe(40);
  });
  it('sends a set orthoHeight for an orthographic camera and omits 0', async () => {
    expect((await pose({ CameraProjection: 'orthographic', CameraOrthoHeight: 2500 })).args.orthoHeight).toBe(2500);
    expect((await pose({ CameraProjection: 'orthographic', CameraOrthoHeight: 0 })).args).not.toHaveProperty('orthoHeight');
  });
});
