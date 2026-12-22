// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { MyLocation, KeyboardDoubleArrowUp, KeyboardDoubleArrowDown, ChevronLeft, ChevronRight, SwapHoriz, Rotate90DegreesCcw, Tune } from '@mui/icons-material';
import { PinBeforeIcon, PinAfterIcon } from './rv-icons';
import { robotGizmoRotation } from '../engine/rv-robot-gizmo-session';
import type { RVViewer } from '../rv-viewer';
import type { RVIKTarget } from '../engine/rv-ik-target';
import type { RVIKPath } from '../engine/rv-ik-path';
import type { RobotHoverContext } from '../engine/rv-robot-hover-context';
import { robotTools } from '../engine/rv-robot-tools-port';
import { hoverMenuFor, type HoverMenuContext, type HoverMenuEntry } from './hover-menu-registry';
import { popoverStore } from './popover-store';

/** Point action bodies and icons arrive only through the robot feature's provider registration. */
export function createRobotPointToolbar(viewer: RVViewer,
  context: (ctx: HoverMenuContext) => RobotHoverContext | null,
  pointPath: (ctx: HoverMenuContext) => RVIKPath | undefined,
  toolbarPoint: (ctx: HoverMenuContext) => boolean): HoverMenuEntry[] {
  const registry = hoverMenuFor(viewer);
  let configurationRevision = -1, configurationPath: RVIKPath | undefined;
  let pointConfigurations = new WeakMap<RVIKTarget, ReturnType<NonNullable<typeof robotTools.current>['pointConfigurations']> | undefined>();
  const targetPath = (ctx: HoverMenuContext) => viewer.registry?.getPathForNode((context(ctx)!.candidate ?? context(ctx)!.point!).node);
  const ikPoint = (ctx: HoverMenuContext) => toolbarPoint(ctx) && !!context(ctx)?.point;
  const adapterPoint = (ctx: HoverMenuContext) => toolbarPoint(ctx) && !!context(ctx)?.candidate;
  const extensionChoices = (ctx: HoverMenuContext) => { const c = context(ctx)!.candidate!; return c.adapter.configurations(c); };
  const pointArgs = (ctx: HoverMenuContext) => ({ targetPath: targetPath(ctx), pathPath: pointPath(ctx) && viewer.registry?.getPathForNode(pointPath(ctx)!.node) });
  const reorderArgs = (ctx: HoverMenuContext, dir: number) => {
    const c = context(ctx), path = pointPath(ctx), fromIndex = path?.targets.indexOf(c!.point!) ?? -1;
    return { ...pointArgs(ctx), fromIndex, toIndex: fromIndex + dir };
  };
  const configurations = (ctx: HoverMenuContext) => {
    const c = context(ctx)!, revision = registry.getSnapshot();
    const path = pointPath(ctx);
    if (configurationRevision !== revision || configurationPath !== path) {
      configurationPath = path;
      configurationRevision = revision; pointConfigurations = new WeakMap();
    }
    if (!pointConfigurations.has(c.point!)) pointConfigurations.set(c.point!, robotTools.current?.pointConfigurations(c.robot, c.point!, path));
    return pointConfigurations.get(c.point!);
  };
  const configLabel = (ctx: HoverMenuContext) => {
    const set = configurations(ctx);
    return `${set && set.selectedIndex >= 0 ? set.selectedIndex + 1 : '–'}/${set?.solutions.length ?? 0}`;
  };
  const configArgs = (ctx: HoverMenuContext, dir: number) => {
    const set = configurations(ctx), n = set?.solutions.length ?? 0, current = set?.selectedIndex ?? -1;
    return { ...pointArgs(ctx), solutionIndex: n ? (current < 0 ? (dir > 0 ? 0 : n - 1) : (current + dir + n) % n) : 0 };
  };
  const interpolationLabel = (ctx: HoverMenuContext) => context(ctx)!.point!.InterpolationToTarget === 'Linear' ? 'LIN' : 'PTP';
  return [
    ...([-1, 1] as const).map((dir): HoverMenuEntry => ({
      id: dir < 0 ? 'adapter-config-previous' : 'adapter-config-next', label: dir < 0 ? 'Previous solution' : 'Next solution',
      presentation: dir < 0 ? 'stepper-previous' : 'stepper-next', icon: dir < 0 ? ChevronLeft : ChevronRight,
      order: dir < 0 ? 17 : 18, group: 'configuration', appliesTo: adapterPoint,
      valueLabel: ctx => { const choices = extensionChoices(ctx); return `${choices.findIndex(x => x.selected) + 1}/${choices.length}`; },
      disabledReason: ctx => extensionChoices(ctx).length < 2 ? 'Fewer than two configurations' : undefined,
      command: { id: 'robot.point.chooseConfiguration', args: ctx => { const choices = extensionChoices(ctx); return { targetPath: targetPath(ctx), index: (choices.findIndex(x => x.selected) + dir + choices.length) % choices.length }; } },
    })),
    { id: 'point-parameters', label: 'Edit parameters', icon: Tune, order: 10, group: 'parameters',
      appliesTo: ctx => toolbarPoint(ctx) || !!context(ctx)?.candidate, keepOpen: true, toggle: true, popoverId: 'ik-target',
      state: () => popoverStore.getSnapshot()?.id === 'ik-target' && popoverStore.getSnapshot()?.anchor === 'toolbar' ? 'active' : 'unknown',
      command: { id: 'ik.target.toggleParameters', args: ctx => ({ targetPath: targetPath(ctx) }) } },
    { id: 'point-teach', label: 'Teach', shortLabel: 'Teach', tooltip: 'Teach: take the current robot pose into this point', icon: MyLocation, order: 11, group: 'teach', appliesTo: ikPoint,
      command: { id: 'ik.target.teach', args: ctx => ({ targetPath: targetPath(ctx) }) } },
    ...(['before', 'after'] as const).map((where, i): HoverMenuEntry => ({
      id: `insert-${where}`, label: `+ ${where}`, tooltip: `Insert a new point ${where} this one`, icon: where === 'before' ? PinBeforeIcon : PinAfterIcon, order: 12 + i, group: 'insert', appliesTo: ikPoint,
      command: { id: 'ik.target.insert', args: ctx => ({ ...pointArgs(ctx), where }) },
    })),
    ...([-1, 1] as const).map((dir): HoverMenuEntry => ({
      id: dir < 0 ? 'up' : 'down', label: dir < 0 ? 'Up' : 'Down', tooltip: dir < 0 ? 'Move this point up in the path' : 'Move this point down in the path',
      icon: dir < 0 ? KeyboardDoubleArrowUp : KeyboardDoubleArrowDown,
      order: dir < 0 ? 14 : 15, group: 'reorder', appliesTo: ikPoint,
      disabledReason: ctx => {
        const path = pointPath(ctx), { toIndex } = reorderArgs(ctx, dir);
        return !path || toIndex < 0 || toIndex >= path.targets.length ? 'End of path' : undefined;
      },
      command: { id: 'ik.target.reorder', args: ctx => reorderArgs(ctx, dir) },
    })),
    { id: 'interpolation', label: interpolationLabel, shortLabel: interpolationLabel, icon: SwapHoriz,
      tooltip: 'Motion type: PTP or LIN', presentation: 'text', toggle: true, textOptions: ['PTP', 'LIN'], valueLabel: interpolationLabel,
      order: 16, group: 'interpolation', appliesTo: ikPoint, state: ctx => interpolationLabel(ctx) === 'LIN' ? 'active' : 'ok',
      command: { id: 'ik.target.setInterpolation', args: ctx => ({ targetPath: targetPath(ctx), mode: interpolationLabel(ctx) === 'LIN' ? 'PointToPoint' : 'Linear' }) } },
    ...([-1, 1] as const).map((dir): HoverMenuEntry => ({
      id: dir < 0 ? 'config-previous' : 'config-next',
      label: ctx => dir < 0 ? `◀ ${configLabel(ctx)}` : `${configLabel(ctx)} ▶`,
      tooltip: dir < 0 ? 'Previous solution' : 'Next solution',
      presentation: dir < 0 ? 'stepper-previous' : 'stepper-next', valueLabel: undefined,
      icon: dir < 0 ? ChevronLeft : ChevronRight, order: dir < 0 ? 17 : 18, group: 'configuration', appliesTo: ikPoint,
      disabledReason: ctx => (configurations(ctx)?.solutions.length ?? 0) < 2 ? 'Fewer than two configurations' : undefined,
      command: { id: 'ik.target.solve', args: ctx => configArgs(ctx, dir) },
    })),
    { id: 'config-solutions', label: 'Solutions', tooltip: 'Choose a solution; hover to preview',
      presentation: 'stepper-value', valueLabel: configLabel, icon: Tune, order: 17.5, group: 'configuration',
      appliesTo: ikPoint, keepOpen: true, toggle: true, popoverId: 'ik-solutions',
      state: () => popoverStore.getSnapshot()?.id === 'ik-solutions' ? 'active' : 'unknown',
      command: { id: 'ik.target.toggleSolutions', args: pointArgs } },
    { id: 'point-rotate', label: 'Rotate', tooltip: 'Rotate: show rotation handles', icon: Rotate90DegreesCcw,
      order: 19, group: 'transform', appliesTo: toolbarPoint, keepOpen: true, toggle: true,
      state: () => robotGizmoRotation() ? 'active' : 'unknown',
      command: { id: 'ik.robot.toggleRotation', args: () => ({ on: !robotGizmoRotation() }) } },
  ];
}
