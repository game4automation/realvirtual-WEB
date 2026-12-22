// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { PluginContext } from '../rv-plugin-context';
import { parseWebStartLayout } from './rv-web-start-layout';
import { resolveStartLayout } from './rv-start-layout-source';
import { listOpenerKinds, panelOpeners, whenPanelHostReady } from '../hmi/panel-registry';
import { isProblemsPanelClosedByUser, reportProblem } from '../hmi/problems-store';
import { whenInteractionReleased } from '../hmi/usage-gate';
import { entryViewPreset, isUseCaseEntry } from '../rv-entry-intent';
import { ensureSessionOverlayCommandsRegistered } from '../hmi/session-overlay-commands';
import { ensureCameraCommandsRegistered } from '../hmi/camera-commands';
import { ensureUiPanelCommandsRegistered } from '../hmi/ui-panel-commands';
import { ensureViewCommandsRegistered } from '../hmi/view-commands';
import { isCompactViewport } from '../../hooks/mobile-breakpoint';

/**
 * Registers the command families a start layout dispatches, so the layout never depends on
 * whichever UI module or plugin (the MCP bridge in particular) happened to register them first.
 * `sim.*` comes from the core SimControllerPlugin; the engine does not import plugin code.
 */
export function ensureStartLayoutCommandsRegistered(): void {
  ensureSessionOverlayCommandsRegistered(); // workspace.setMode, group.*, view.overlay, view.autoFilter
  ensureCameraCommandsRegistered(); // camera.setPose
  ensureUiPanelCommandsRegistered(); // ui.panel, ui.panel.open, ui.panel.close
  ensureViewCommandsRegistered(); // view.renderMode
}

export interface ApplyReport {
  applied: string[];
  skipped: { what: string; reason: string }[];
  aborted?: boolean;
}

/** Apply only the main document's root extras, through the command registry. */
export async function applyWebStartLayout({ viewer: context, openId, signal, path }: {
  viewer: PluginContext; openId: number; signal?: AbortSignal; path?: string;
}): Promise<ApplyReport> {
  const report: ApplyReport = { applied: [], skipped: [] };
  const root = context.documentRoot();
  const stale = () => {
    if (signal?.aborted || context.documentOpenId !== openId || context.documentRoot() !== root) {
      report.aborted = true;
      return true;
    }
    return false;
  };
  const skip = (what: string, reason: string) => {
    if (stale()) return;
    report.skipped.push({ what, reason });
    const message = `Start layout skipped "${what}": ${reason}`;
    reportProblem({ id: `start-layout-skipped:${openId}:${what}`, code: 'start-layout-skipped',
      severity: 'warning', title: message, detail: message });
  };
  if (stale() || !root) return report;
  if (path !== undefined && path !== context.nodes?.getPathForNode(root) && path !== context.nodes?.getAddressForNode(root)) {
    skip('layout', 'Only the main document root can supply a start layout');
    return report;
  }
  if (context.startLayoutEditorExplicit) return report;
  const { raw } = resolveStartLayout(root);
  if (!raw || raw.Enabled === false) return report;
  const parsed = parseWebStartLayout(raw);
  for (const issue of parsed.issues) {
    // Lazy opener kinds are checked after activation below.
    if (!/^Panels\[\d+\]\.Kind$/.test(issue.field)) skip(issue.field, issue.message);
  }
  if (!parsed.valid) return report;
  const c = parsed.config;
  if (!c.Enabled) return report;
  ensureStartLayoutCommandsRegistered();
  // quiet: a failure is no finding (nothing reported, nothing listed as skipped).
  const run = async (id: string, args: unknown, what = id, quiet = false) => {
    if (stale()) return;
    const fail = (reason: string) => { if (!quiet) skip(what, reason); };
    try {
      const result = await context.executeLayoutCommand(id, args, signal);
      if (stale()) return;
      if (!result.ok) fail(result.reason);
      else {
        const value = result.value as { error?: string; mode?: string } | undefined;
        if (value?.error) fail(value.error);
        else if (id === 'workspace.setMode' && value?.mode !== c.Mode) fail('Mode change was refused');
        else report.applied.push(what);
      }
    } catch (error) { if (!stale()) fail(error instanceof Error ? error.message : String(error)); }
  };
  if (c.Mode !== 'keep') await run('workspace.setMode', { mode: c.Mode });
  if (stale()) return report;
  // Compact viewports (phones, same query as FloatingPanel) get no extra windows: they would cover the machine.
  // Open entries are skipped silently (report only, no Problems entry); close entries still run.
  // A Problems window the user closed stays closed (per-viewer preference): also skipped silently.
  const compact = isCompactViewport();
  for (const [index, panel] of c.Panels.entries()) {
    const what = `Panels[${index}] (${panel.Kind})`;
    if (compact && panel.Open) { report.skipped.push({ what, reason: 'mobile' }); continue; }
    // A use-case entry from the website keeps the scene free: no Problems window opens by itself.
    if (panel.Open && panel.Kind === 'problems' && isUseCaseEntry()) { report.skipped.push({ what, reason: 'use-case entry' }); continue; }
    try { await whenPanelHostReady(panel.Kind); }
    catch (error) { skip(what, error instanceof Error ? error.message : String(error)); continue; }
    if (stale()) return report;
    if (!listOpenerKinds().includes(panel.Kind)) {
      for (const feature of context.panelOpenerFeatures()) {
        try { await context.ensureFeature(feature); await whenPanelHostReady(panel.Kind); }
        catch (error) { if (!stale()) skip(`${what}: ${feature}`, error instanceof Error ? error.message : String(error)); }
        if (stale()) return report;
        if (listOpenerKinds().includes(panel.Kind)) break;
      }
    }
    if (!listOpenerKinds().includes(panel.Kind)) { skip(what, 'Panel opener is unavailable'); continue; }
    let target: string | undefined;
    if (panel.Target) {
      const node = context.resolveReference(panel.Target);
      target = node ? context.nodes?.getAddressForNode(node) ?? undefined : undefined;
      if (!target) { skip(what, 'Target could not be resolved'); continue; }
    }
    // Geometry and collapse belong to the window instance. A multi-instance
    // window (Parametric, plan-2578 P4) has one instance per target: its id must
    // resolve to THAT instance — never to the shared opener id, where every
    // instance of the layout would land on one key (Codex P4-7). When the
    // instance id is not known before opening, it is applied right after the open.
    const opener = panelOpeners.get(panel.Kind);
    const instanceId = (): string | undefined => opener?.currentPanelId?.(target);
    const geometry = (panelId: string) => run('ui.panel', { panelId, collapsed: panel.Collapsed,
      ...(panel.W > 0 && panel.H > 0 ? { rect: [panel.X, panel.Y, panel.W, panel.H] } : { pos: [panel.X, panel.Y] }) }, `${what}: geometry`);
    const perInstance = opener?.multiInstance === true && target !== undefined;
    const geometryAfterOpen = perInstance && instanceId() === undefined;
    if (!geometryAfterOpen) await geometry(instanceId() ?? panel.Kind);
    if (stale()) return report;
    if (panel.Kind === 'problems' && panel.Open && isProblemsPanelClosedByUser()) {
      report.skipped.push({ what, reason: 'closed by the user' });
      continue;
    }
    // A surface that may not close (an operator ControlWindow, plan-2578 W5/W11)
    // keeps its window; the layout's Collapsed above already applied. Silent, like
    // the case above: an older layout that stored it closed is no fault of the user.
    const closeRefusal = panel.Open ? undefined : panelOpeners.get(panel.Kind)?.closeRefusal?.(target);
    if (closeRefusal) {
      report.skipped.push({ what, reason: closeRefusal });
      continue;
    }
    await run(panel.Open ? 'ui.panel.open' : 'ui.panel.close', { panelId: panel.Kind, target }, what);
    if (stale()) return report;
    if (geometryAfterOpen) {
      const id = instanceId();
      if (id !== undefined) await geometry(id);
      else if (panel.Open) skip(`${what}: geometry`, 'The window instance did not open');
      if (stale()) return report;
    }
  }
  const xyz = (v: { x: number; y: number; z: number }) => [v.x, v.y, v.z];
  // plan-2299: an explicit ?view=<preset> in the URL wins over the layout camera; everything else still applies.
  if (c.UseCamera && entryViewPreset()) skip('camera', 'URL view preset');
  else if (c.UseCamera) {
    // 0 = keep: fov and orthoHeight are sent only when set, and orthoHeight only for an orthographic camera.
    await run('camera.setPose', { position: xyz(c.CameraPosition), target: xyz(c.CameraTarget),
      ...(c.CameraProjection === 'keep' ? {} : { projection: c.CameraProjection }),
      ...(c.CameraFov > 0 ? { fov: c.CameraFov } : {}),
      ...(c.CameraProjection === 'orthographic' && c.CameraOrthoHeight > 0 ? { orthoHeight: c.CameraOrthoHeight } : {}),
      duration: 0 }, 'camera');
  }
  if (stale()) return report;
  // Always sent: an empty GroupIsolation clears an isolation restored from a previous session,
  // because a start layout defines a fixed initial state. Clearing is not a finding: a model
  // without groups (no group registry) has nothing to clear, so an empty isolation never
  // reports a skip (it would open Problems on every demo without groups).
  await run('group.isolate', { group: c.GroupIsolation }, 'group.isolate', !c.GroupIsolation);
  if (stale()) return report;
  for (const g of c.Groups) { await run('group.setVisible', { name: g.Group, visible: g.Visible }, `Group ${g.Group}`); if (stale()) return report; }
  for (const f of c.AutoFilters) { await run('view.autoFilter', { componentType: f.ComponentType, hidden: f.Hidden }, `Auto-filter ${f.ComponentType}`); if (stale()) return report; }
  for (const o of c.Overlays) { await run('view.overlay', { category: o.Category, visible: o.Visible }, `Overlay ${o.Category}`); if (stale()) return report; }
  if (c.RenderMode !== 'keep') await run('view.renderMode', { mode: c.RenderMode });
  if (stale()) return report;
  // 0 = keep. plan-2676 T3: the command maps an old value (< 0.25 -> 0.25, > 20 -> 20), one rule for every caller.
  if (c.SpeedFactor !== 0) await run('sim.speedOverride', { factor: c.SpeedFactor });
  if (stale()) return report;
  // plan-2299: windows and camera may open behind the terms dialog, the simulation starts only after Accept.
  // sim.playPause {paused:false} is idempotent, so the entry arrival (entry=usecase) and this step never double-start or reset.
  if (c.SimState === 'play') { await whenInteractionReleased(); if (stale()) return report; }
  if (c.SimState !== 'keep') await run('sim.playPause', { paused: c.SimState === 'pause' });
  stale();
  return report;
}
