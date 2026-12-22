// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import type { CommandContext } from '../hmi/rv-command-registry';
import { commandRegistry, CommandError } from '../hmi/rv-command-registry';
import { parseWebStartLayout, type StartPanel, type WebStartLayoutConfig } from './rv-web-start-layout';
import { listOpenerKinds, panelOpeners } from '../hmi/panel-registry';
import { getPanelState } from '../hmi/floating-panel-store';
import { OVERLAY_CATEGORIES, isOverlayVisible } from '../overlay-visibility-store';
import { getDriveSpeedOverride } from './rv-speed-override';
import { resolveStartLayout } from './rv-start-layout-source';
import { deriveRenderModeValue } from '../hmi/render-mode-controller';

/** Read-only snapshot; unselected sections retain their authored values. */
export async function captureWebStartLayout({ viewer, context, parts }: {
  viewer: RVViewer; context: CommandContext; parts?: string[];
}): Promise<WebStartLayoutConfig> {
  const c = structuredClone(parseWebStartLayout(resolveStartLayout(viewer.currentModelRoot).raw).config);
  const wants = (part: string) => !parts || parts.includes(part);
  // A start layout places FLOATING windows (geometry, target, collapsed). Docked
  // windows and full-screen overlays are registered openers too since plan-2578
  // P4, but they have no floating geometry; capturing them would make every
  // applied layout close the hierarchy or the dashboard. A context window whose
  // target is no component reference (no `targetComponentType`: an interface id,
  // an AAS id, any node) cannot be restored from a layout either. They stay out.
  const capturable = (Kind: string) => {
    const opener = panelOpeners.get(Kind);
    if (opener?.kind === 'docked' || opener?.kind === 'overlay') return false;
    return opener?.kind !== 'context' || opener.targetComponentType !== undefined;
  };
  // A window classed since P4 (`kind`) without a component target is recorded only
  // while open: a closed entry of a plugin's window would make a later apply report
  // an unavailable opener on a viewer without that plugin. Older openers keep theirs.
  const keepClosed = (Kind: string) => {
    const opener = panelOpeners.get(Kind);
    return opener?.kind === undefined || opener.targetComponentType !== undefined;
  };
  if (wants('panels')) c.Panels = listOpenerKinds().filter(capturable).flatMap(Kind => {
    const opener = panelOpeners.get(Kind);
    return (opener?.instances?.() ?? [{ panelId: opener?.currentPanelId?.() ?? Kind, target: opener?.currentTarget?.(), open: undefined }]).flatMap(instance => {
      if (!(instance.open ?? getPanelState(instance.panelId).open) && !keepClosed(Kind)) return [];
      const state = getPanelState(instance.panelId);
      const target = instance.target;
      let Target: StartPanel['Target'] = null;
      if (target) {
        if (!target.includes('#')) throw new CommandError(`Panel ${Kind} did not supply a NodeId address`);
        const resolved = viewer.registry?.resolveRefInOccurrence('', { address: target });
        const componentType = panelOpeners.get(Kind)?.targetComponentType
          ?? (resolved?.status === 'resolved' ? Object.keys(resolved.node.userData.realvirtual ?? {}).filter(key => /^[A-Z]/.test(key) && key !== 'NodeId').map(key => `realvirtual.${key}`)[0] : undefined);
        if (!componentType) throw new CommandError(`Panel ${Kind} target has no component type`);
        Target = { type: 'ComponentReference', address: target, componentType };
      }
      const r = state.rect;
      const standardSize = !!r && r.w === state.defaultSize?.w && r.h === state.defaultSize?.h;
      return [{ Kind, Target, Open: instance.open ?? state.open, X: r?.x ?? 0, Y: r?.y ?? 0,
        W: r && !standardSize ? r.w : 0, H: r && !standardSize ? r.h : 0, Collapsed: state.collapsed }];
    });
  });
  if (wants('camera')) {
    const result = await commandRegistry.execute('camera.getPose', {}, { viewer, origin: context.origin ?? 'ui', signal: context.signal });
    if (!result.ok) throw new CommandError(result.reason);
    const pose = result.value as { position: number[]; target: number[]; projection: 'perspective' | 'orthographic'; fov: number; orthoHeight?: number };
    const vec = (v: number[]) => ({ x: v[0], y: v[1], z: v[2] });
    Object.assign(c, { UseCamera: true, CameraPosition: vec(pose.position), CameraTarget: vec(pose.target),
      CameraProjection: pose.projection, CameraFov: pose.fov, CameraOrthoHeight: pose.orthoHeight ?? 0 });
  }
  if (wants('mode')) {
    const mode = viewer.modes.activeMode;
    c.Mode = ['hmi', 'commissioning', 'des', 'planner'].includes(mode ?? '') ? mode as WebStartLayoutConfig['Mode'] : 'keep';
  }
  if (wants('sim')) { c.SimState = viewer.isSimulationPaused ? 'pause' : 'play'; c.SpeedFactor = getDriveSpeedOverride(); }
  if (wants('overlays')) c.Overlays = OVERLAY_CATEGORIES.map(({ id }) => ({ Category: id, Visible: isOverlayVisible(id) }));
  if (wants('groups')) {
    c.Groups = viewer.groups?.getAll().map(g => ({ Group: g.name, Visible: g.visible })) ?? [];
    c.GroupIsolation = viewer.groups?.isolatedGroupName ?? '';
  }
  if (wants('autoFilters')) c.AutoFilters = viewer.autoFilters?.getAll().map(g => ({ ComponentType: g.type, Hidden: !g.visible })) ?? [];
  if (wants('renderMode')) {
    const mode = deriveRenderModeValue(viewer);
    c.RenderMode = mode === 'wireframe' ? 'keep' : mode;
  }
  const freeze = (value: unknown): void => {
    if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  };
  freeze(c);
  return c;
}
