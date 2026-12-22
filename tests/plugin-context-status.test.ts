// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Mesh, Object3D, Scene } from 'three';
import { PluginContextImpl, type PluginContext } from '../src/core/rv-plugin-context';
import { callPlugin } from '../src/core/rv-viewer';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import { ErrorStore } from '../src/core/engine/rv-error-store';
import { ERROR_COLOR, WARNING_COLOR } from '../src/core/engine/rv-error-visual';
import { ATTENTION_OUTLINE_GEOMETRY } from '../src/core/engine/rv-outline-manager';
import { clearAllStatusOutlines, hideStatusOutline, showStatusOutline, statusOutlineClaimOwners } from '../src/core/engine/rv-status-outline';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setComponentInstance } from '../src/core/engine/rv-component-registry';
import { createCoreViewer, resetModeStorage } from './helpers/core-toggle-viewer';

beforeEach(resetModeStorage);
const hosts: ReturnType<typeof createCoreViewer>['viewer'][] = [];
afterEach(() => { for (const host of hosts.splice(0)) clearAllStatusOutlines(host); });

function setup(hooks: Partial<RVViewerPlugin> = {}) {
  const harness = createCoreViewer();
  const errorStore = new ErrorStore();
  const highlighter = { setAuxEmphasis: vi.fn(), flash: vi.fn() };
  const outlineManager = { setStatusStyle: vi.fn(), setStatusOutlined: vi.fn(), clearStatus: vi.fn() };
  Object.assign(harness.viewer, { errorStore, highlighter, outlineManager, scene: new Scene() });
  harness.internals._pluginContext = new PluginContextImpl(harness.viewer);
  let ctx!: PluginContext;
  const plugin: RVViewerPlugin = {
    id: 'monitor',
    init: (_viewer, context) => { ctx = context!; },
    ...hooks,
  };
  harness.viewer.use(plugin);
  hosts.push(harness.viewer);
  return { ...harness, ctx, plugin, errorStore, highlighter, outlineManager };
}

describe('PluginContext.status', () => {
  it('keeps the namespaced message card and claims the standard thin pulsing yellow outline', () => {
    const { ctx, errorStore, highlighter, outlineManager } = setup();
    const node = new Mesh();
    const status = { severity: 'warning' as const, text: 'Inspect motor' };
    ctx.status.set('motor', node, status);
    expect(errorStore.getActive()).toMatchObject([
      { path: 'monitor:motor', severity: 'warning', text: 'Inspect motor', node },
    ]);
    expect(statusOutlineClaimOwners()).toEqual(['plugin-context-status']);
    expect(outlineManager.setStatusStyle).toHaveBeenLastCalledWith(expect.objectContaining({
      ...ATTENTION_OUTLINE_GEOMETRY, visibleEdgeColor: WARNING_COLOR, pulsePeriod: 0.6,
    }));
    expect(outlineManager.setStatusOutlined).toHaveBeenLastCalledWith([node]);
    ctx.status.set('motor', node, status);
    ctx.status.set('motor', node, { ...status, text: 'Inspect bearing' });
    expect(errorStore.getActive()[0].text).toBe('Inspect bearing');
    expect(outlineManager.setStatusOutlined).toHaveBeenCalledTimes(1);
    expect(highlighter.setAuxEmphasis).not.toHaveBeenCalled();
    expect(highlighter.flash).not.toHaveBeenCalled();
  });

  it('prioritizes errors across plugins, unions only error nodes, and restores warnings when errors clear', () => {
    const { ctx, viewer, outlineManager, errorStore } = setup();
    const other = new PluginContextImpl(viewer).forPlugin('other');
    const yellow = new Mesh();
    const red = new Mesh();
    const secondRed = new Mesh();
    ctx.status.set('motor', yellow, { severity: 'warning', text: 'Inspect' });
    other.status.set('motor', red, { severity: 'error', text: 'Stop' });
    ctx.status.set('drive', secondRed, { severity: 'error', text: 'Stop drive' });
    expect(statusOutlineClaimOwners()).toEqual(['plugin-context-status']);
    expect(outlineManager.setStatusStyle).toHaveBeenLastCalledWith(expect.objectContaining({ visibleEdgeColor: ERROR_COLOR }));
    expect(new Set(outlineManager.setStatusOutlined.mock.lastCall![0])).toEqual(new Set([red, secondRed]));
    expect(errorStore.getCount()).toBe(3); // The warning card is still active.
    ctx.status.clear('drive');
    expect(outlineManager.setStatusOutlined).toHaveBeenLastCalledWith([red]);
    other.clearStatus();
    expect(outlineManager.setStatusStyle).toHaveBeenLastCalledWith(expect.objectContaining({ visibleEdgeColor: WARNING_COLOR }));
    expect(outlineManager.setStatusOutlined).toHaveBeenLastCalledWith([yellow]);
    expect(errorStore.getActive().map((e) => e.path)).toEqual(['monitor:motor']);
    ctx.status.clear('motor');
    expect(statusOutlineClaimOwners()).toEqual([]);
    expect(outlineManager.clearStatus).toHaveBeenCalledOnce();
  });

  it('unions warning nodes, deduplicates targets and handles retargeting, downgrade and repeated clear', () => {
    const { ctx, outlineManager, errorStore } = setup();
    const first = new Mesh();
    const replacement = new Mesh();
    ctx.status.set('a', first, { severity: 'warning', text: 'Inspect A' });
    ctx.status.set('b', first, { severity: 'warning', text: 'Inspect B' });
    expect(outlineManager.setStatusOutlined).toHaveBeenLastCalledWith([first]);
    ctx.status.set('b', replacement, { severity: 'error', text: 'Stop B' });
    expect(outlineManager.setStatusOutlined).toHaveBeenLastCalledWith([replacement]);
    ctx.status.set('b', replacement, { severity: 'warning', text: 'Inspect B' });
    expect(outlineManager.setStatusOutlined).toHaveBeenLastCalledWith([first, replacement]);
    ctx.status.clear('a');
    ctx.status.clear('b');
    expect(errorStore.getCount()).toBe(0);
    expect(statusOutlineClaimOwners()).toEqual([]);
    const calls = outlineManager.clearStatus.mock.calls.length;
    ctx.status.clear('b');
    expect(outlineManager.clearStatus).toHaveBeenCalledTimes(calls);
  });

  it('preserves other persistent owners and restores them after releasing the facade claim', () => {
    const { ctx, viewer, outlineManager } = setup();
    const collision = new Mesh();
    const alarm = new Mesh();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      showStatusOutline(viewer, [collision], WARNING_COLOR, { ownerKey: 'collision', pulsePeriod: 0.6 });
      ctx.status.set('a', alarm, { severity: 'warning', text: 'Inspect' });
      expect(outlineManager.setStatusOutlined).toHaveBeenLastCalledWith([collision, alarm]);
      ctx.status.set('a', alarm, { severity: 'error', text: 'Stop' });
      expect(statusOutlineClaimOwners()).toEqual(['collision', 'plugin-context-status']);
      expect(outlineManager.setStatusOutlined).toHaveBeenLastCalledWith([alarm]);
      ctx.status.clear('a');
      expect(statusOutlineClaimOwners()).toEqual(['collision']);
      expect(outlineManager.setStatusOutlined).toHaveBeenLastCalledWith([collision]);
      hideStatusOutline(viewer, 'collision');
    } finally { warn.mockRestore(); }
  });

  it('updates its claim under a transient interrupt and restores the latest nodes when it ends', () => {
    const { ctx, viewer, outlineManager } = setup();
    const first = new Mesh();
    const replacement = new Mesh();
    const pulse = new Mesh();
    ctx.status.set('a', first, { severity: 'warning', text: 'Inspect' });
    showStatusOutline(viewer, [pulse], ERROR_COLOR, { ownerKey: 'pulse', transient: true });
    ctx.status.set('a', replacement, { severity: 'error', text: 'Stop' });
    expect(outlineManager.setStatusOutlined).toHaveBeenLastCalledWith([pulse]);
    hideStatusOutline(viewer, 'pulse');
    expect(outlineManager.setStatusOutlined).toHaveBeenLastCalledWith([replacement]);
    expect(outlineManager.setStatusStyle).toHaveBeenLastCalledWith(expect.objectContaining({ visibleEdgeColor: ERROR_COLOR }));
  });

  it.each(['onModelCleared', 'onDeactivate', 'onModeDeactivate', 'dispose'])(
    'releases its claim when the central lifecycle calls %s, even if a hook throws', (method) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const { ctx, plugin, errorStore, outlineManager } = setup({
          [method]: () => { throw new Error('Hook failed'); },
        });
        for (const key of ['a', 'b']) ctx.status.set(key, new Mesh(), { severity: 'error', text: key });
        errorStore.setActive('Model/WebError', true, 'Existing alarm');
        callPlugin(plugin, method);
        expect(errorStore.getActive().map((e) => e.path)).toEqual(['Model/WebError']);
        expect(statusOutlineClaimOwners()).toEqual([]);
        expect(outlineManager.clearStatus).toHaveBeenCalledOnce();
        expect(error).toHaveBeenCalledOnce();
      } finally { error.mockRestore(); }
    },
  );

  it('cleans a plugin without model hooks on model clear, user toggle and removal', () => {
    const { ctx, viewer, clear, errorStore } = setup();
    const node = new Mesh();
    ctx.status.set('motor', node, { severity: 'warning', text: 'Inspect' });
    clear();
    expect(errorStore.getCount()).toBe(0);
    expect(statusOutlineClaimOwners()).toEqual([]);
    ctx.status.set('motor', node, { severity: 'warning', text: 'Inspect' });
    viewer.setPluginUserEnabled('monitor', false);
    expect(errorStore.getCount()).toBe(0);
    expect(statusOutlineClaimOwners()).toEqual([]);
    viewer.setPluginUserEnabled('monitor', true);
    ctx.status.set('motor', node, { severity: 'error', text: 'Stop' });
    expect(viewer.removePlugin('monitor')).toBe(true);
    expect(errorStore.getCount()).toBe(0);
    expect(statusOutlineClaimOwners()).toEqual([]);
  });

  it('tears down one plugin without releasing another plugin’s active status', () => {
    const { ctx, viewer, plugin, outlineManager } = setup();
    const other = new PluginContextImpl(viewer).forPlugin('other');
    const remaining = new Mesh();
    ctx.status.set('motor', new Mesh(), { severity: 'error', text: 'Stop' });
    other.status.set('motor', remaining, { severity: 'warning', text: 'Inspect' });
    callPlugin(plugin, 'dispose');
    expect(statusOutlineClaimOwners()).toEqual(['plugin-context-status']);
    expect(outlineManager.setStatusOutlined).toHaveBeenLastCalledWith([remaining]);
    other.clearStatus();
    expect(statusOutlineClaimOwners()).toEqual([]);
  });

  it('provides component discovery and the existing reference resolver through the context', () => {
    const { ctx, viewer } = setup();
    const node = new Object3D();
    const component = { SignalInt: 'Signal' };
    setComponentInstance(node, component);
    Object.assign(viewer, { registry: new NodeRegistry() });
    expect(ctx.scene.getComponents(node)).toEqual([component]);
    expect(ctx.nodes?.resolveRef).toBe(viewer.registry?.resolveRef);
  });
});
