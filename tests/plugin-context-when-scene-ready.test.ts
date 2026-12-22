// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { PluginContextImpl } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';
import { installStageRecordCapabilities } from '../src/core/facades/stage-record-facades';

describe('PluginContext.whenSceneReady', () => {
  it('delegates to the viewer and stays pending until its scene is ready', async () => {
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => { finish = resolve; });
    const viewer = { whenSceneReady: vi.fn(() => ready) };
    const ctx = new PluginContextImpl(viewer as unknown as RVViewer).forPlugin('monitor');
    let resolved = false;
    expect(ctx.whenSceneReady()).toBe(ready);
    void ready.then(() => { resolved = true; });
    await Promise.resolve();
    expect(resolved).toBe(false);
    finish();
    await ready;
    expect(resolved).toBe(true);
    expect(viewer.whenSceneReady).toHaveBeenCalledOnce();
  });

  it('works for late activation and remains available after optional recording capabilities unload', async () => {
    const ready = Promise.resolve();
    const viewer = { whenSceneReady: vi.fn(() => ready) };
    await ready;
    const ctx = new PluginContextImpl(viewer as unknown as RVViewer).forPlugin('late-monitor');
    const coreMethod = ctx.whenSceneReady;
    const uninstall = installStageRecordCapabilities();
    try { expect(ctx.whenSceneReady).toBe(coreMethod); } finally { uninstall(); }
    expect(ctx.whenSceneReady).toBe(coreMethod);
    await expect(ctx.whenSceneReady()).resolves.toBeUndefined();
  });
});
