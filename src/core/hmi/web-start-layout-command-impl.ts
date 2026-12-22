// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { commandRegistry, CommandError, type CommandImpl } from './rv-command-registry';
import { reportProblem } from './problems-store';
import type { LayoutArgs } from './web-start-layout-commands';

import { getActiveEditTarget, getActivePersistenceTarget } from './rv-edit-target';
import { ensureComponentCommandsRegistered } from './component-commands';
import { showInstruction } from './instruction-store';
import { resolveStartLayout, sceneSettingsStartPatch } from '../engine/rv-start-layout-source';
import { ensureSceneSettingsCommandsRegistered } from './scene-settings-commands';
import { captureWebStartLayout } from '../engine/rv-web-start-layout-capture';
import { applyWebStartLayout } from '../engine/rv-web-start-layout-apply';

export const layoutApply: CommandImpl<LayoutArgs, unknown> = {
  enabled: () => true,
  async run(ctx, args) {
    const root = ctx.viewer.currentModelRoot;
    const openId = ctx.viewer.documentOpenId;
    try {
      await ctx.viewer.features.ensure('web-start-layout', 'command:layout.apply');
    } catch (error) {
      if (ctx.signal?.aborted || ctx.isCurrent?.() === false || root !== ctx.viewer.currentModelRoot || openId !== ctx.viewer.documentOpenId) return { ok: false, applied: [], skipped: [], aborted: true };
      const reason = error instanceof Error ? error.message : String(error);
      const message = `Start layout skipped "layout.apply": ${reason}`;
      reportProblem({ id: `start-layout-skipped:${openId}:layout.apply`, code: 'start-layout-skipped', severity: 'warning', title: message, detail: message });
      return { ok: false, applied: [], skipped: [{ what: 'layout.apply', reason }] };
    }
    if (ctx.signal?.aborted || ctx.isCurrent?.() === false || root !== ctx.viewer.currentModelRoot || openId !== ctx.viewer.documentOpenId) return { ok: false, applied: [], skipped: [], aborted: true };
    const report = await applyWebStartLayout({ viewer: ctx.viewer._pluginContext, openId, path: args?.path, signal: ctx.signal });
    return { ok: !report.aborted && report.skipped.length === 0, ...report };
  },
};

export const layoutCapture: CommandImpl<LayoutArgs, unknown> = {
  enabled: () => true,
  async run(ctx, args) {
    const root = ctx.viewer.currentModelRoot;
    const openId = ctx.viewer.documentOpenId;
    await ctx.viewer.features.ensure('web-start-layout', 'command:layout.capture');
    if (ctx.signal?.aborted || ctx.isCurrent?.() === false || root !== ctx.viewer.currentModelRoot || openId !== ctx.viewer.documentOpenId) throw new CommandError('The document changed while loading the start layout');
    const toast = (text: string) => showInstruction({ id: 'start-layout-capture', text,
      anchor: { kind: 'edge', edge: 'bottom' }, style: 'toast', autoClearAfterMs: 6000, source: 'start-layout' });
    try {
      const target = getActiveEditTarget();
      if (!target.available || getActivePersistenceTarget() === 'none') throw new CommandError('This document cannot be saved here, so the start layout cannot be captured.');
      if (!root) throw new CommandError('No model is loaded');
      const source = resolveStartLayout(root).source;
      const path = ctx.viewer.registry?.getPathForNode(root);
      if (!path || (args?.path && args.path !== path && args.path !== ctx.viewer.registry?.getAddressForNode(root))) throw new CommandError('Only the main document root can supply a start layout');
      const props = await captureWebStartLayout({ viewer: ctx.viewer, context: ctx, parts: args?.parts });
      if (ctx.signal?.aborted || ctx.isCurrent?.() === false || root !== ctx.viewer.currentModelRoot || openId !== ctx.viewer.documentOpenId || target !== getActiveEditTarget()) throw new CommandError('The document changed while capturing the start layout');
      if (resolveStartLayout(root).source !== source) throw new CommandError('The start layout source changed while capturing');
      ensureComponentCommandsRegistered();
      // A partial SceneSettings capture writes only its selected fields, preserving even absent
      // and invalid authored values in the unselected sections. Legacy capture retains
      // the complete parsed snapshot and field writes used before coexistence.
      const sections: Record<string, readonly string[]> = {
        camera: ['UseCamera', 'CameraPosition', 'CameraTarget', 'CameraProjection', 'CameraFov', 'CameraOrthoHeight'],
        mode: ['Mode'], sim: ['SimState', 'SpeedFactor'], panels: ['Panels'], overlays: ['Overlays'],
        groups: ['Groups', 'GroupIsolation'], autoFilters: ['AutoFilters'], renderMode: ['RenderMode'],
      };
      const captured = source !== 'legacy' && args?.parts ? Object.fromEntries(args.parts.flatMap(part => (sections[part] ?? [])
        .map(field => [field, props[field as keyof typeof props]]))) : { ...props };
      ensureSceneSettingsCommandsRegistered();
      const result = source === 'legacy'
        ? await commandRegistry.execute('component.setFields', { path, type: 'WebStartLayout', props: JSON.stringify(captured) }, { viewer: ctx.viewer, origin: ctx.origin ?? 'ui', signal: ctx.signal, isCurrent: ctx.isCurrent })
        : await commandRegistry.execute('sceneSettings.patch', { fields: sceneSettingsStartPatch(captured) }, { viewer: ctx.viewer, origin: ctx.origin ?? 'ui', signal: ctx.signal, isCurrent: ctx.isCurrent });
      if (!result.ok) throw new CommandError(result.reason);
      const value = result.value as { rejected?: { reason: string }[]; error?: string; ok?: boolean; reason?: string };
      if (value.error || value.ok === false || value.rejected?.length) throw new CommandError(value.error ?? value.reason ?? value.rejected![0].reason);
      toast('Start layout captured. Save the document to keep it.');
      return result.value;
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
      throw error;
    }
  },
};
