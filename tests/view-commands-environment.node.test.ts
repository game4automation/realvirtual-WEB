// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-792 — the command `view.environment`: registration, its refusals (unknown id, the
 * deployment lock) and that a run persists the id and asks the viewer for the scene builder.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureViewCommandsRegistered, VIEW_ENVIRONMENT_COMMAND, VIEW_COMMAND_IDS } from '../src/core/hmi/view-commands';
import { RENDER_MODE_LOCKED } from '../src/core/hmi/render-mode-controller';
import { _setEnvironmentScenesForTest, environmentInvalidReason } from '../src/core/hmi/environment-scenes';
import { loadVisualSettings } from '../src/core/hmi/visual-settings-store';
import { setAppConfig } from '../src/core/rv-app-config';
import { fakeRenderViewer } from './helpers/fake-render-viewer';

function installLocalStorage(): void {
  const map = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => { map.clear(); },
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
  });
}

function environmentViewer(): ReturnType<typeof fakeRenderViewer> & { synced: string[] } {
  const v = fakeRenderViewer({ renderMode: 'default' }) as unknown as Record<string, unknown>;
  const synced: string[] = [];
  v['synced'] = synced;
  v['sceneVisuals'] = { syncEnvironmentScene(id: string) { synced.push(id); } };
  return v as unknown as ReturnType<typeof fakeRenderViewer> & { synced: string[] };
}

describe('view.environment', () => {
  let registry: CommandRegistry;
  beforeEach(() => {
    installLocalStorage();
    setAppConfig({});
    registry = new CommandRegistry();
    ensureViewCommandsRegistered(registry);
    _setEnvironmentScenesForTest([{ id: 'factory-hall', label: 'Factory Hall' }]);
  });
  afterEach(() => {
    _setEnvironmentScenesForTest(null);
    setAppConfig({});
    vi.unstubAllGlobals();
  });

  it('is registered once, eager, without an MCP tool of its own', () => {
    const d = registry.get(VIEW_ENVIRONMENT_COMMAND)!;
    expect(d).toBeDefined();
    expect(d.argsSchema).toEqual({ id: 'string' });
    expect(d.readOnly).toBe(false);
    expect(d.eagerImpl).toBeDefined();
    expect(d.mcp).toBeUndefined();
    expect(VIEW_COMMAND_IDS).toContain(VIEW_ENVIRONMENT_COMMAND);
    expect(registry.list().filter((x) => x.id === VIEW_ENVIRONMENT_COMMAND)).toHaveLength(1);
  });

  it('refuses an unknown id with a reason that names the choices, and runs nothing', async () => {
    const viewer = environmentViewer();
    const refusal = registry.enabled(VIEW_ENVIRONMENT_COMMAND, { id: 'castle' }, viewer);
    expect(refusal).toEqual({ reason: environmentInvalidReason() });
    expect((refusal as { reason: string }).reason).toBe('id must be one of none|factory-hall');
    expect(registry.enabled(VIEW_ENVIRONMENT_COMMAND, {}, viewer)).toEqual({ reason: environmentInvalidReason() });
    const result = await registry.execute(VIEW_ENVIRONMENT_COMMAND, { id: 'castle' }, { origin: 'mcp', viewer });
    expect(result.ok).toBe(false);
    expect(viewer.synced).toEqual([]);
    expect(loadVisualSettings().environment).toBe('none');
  });

  it('refuses under the Visual settings deployment lock with the render-mode reason', () => {
    setAppConfig({ lockedTabs: ['visual'] });
    const viewer = environmentViewer();
    expect(registry.enabled(VIEW_ENVIRONMENT_COMMAND, { id: 'factory-hall' }, viewer)).toEqual({ reason: RENDER_MODE_LOCKED });
    // Even for an id that is invalid anyway: ONE reason, the lock.
    expect(registry.enabled(VIEW_ENVIRONMENT_COMMAND, { id: 'castle' }, viewer)).toEqual({ reason: RENDER_MODE_LOCKED });
  });

  it('persists the id, asks for the builder, and takes the model out again with none', async () => {
    const viewer = environmentViewer();
    const on = await registry.execute(VIEW_ENVIRONMENT_COMMAND, { id: 'factory-hall' }, { origin: 'ui', viewer });
    expect(on.ok).toBe(true);
    expect(loadVisualSettings().environment).toBe('factory-hall');
    const off = await registry.execute(VIEW_ENVIRONMENT_COMMAND, { id: 'none' }, { origin: 'ui', viewer });
    expect(off.ok).toBe(true);
    expect(loadVisualSettings().environment).toBe('none');
    expect(viewer.synced).toEqual(['factory-hall', 'none']);
  });
});
