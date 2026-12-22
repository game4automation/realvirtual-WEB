// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { MyLocation, ChevronLeft, ChevronRight, Home, Public, RotateRight, Speed, Stop, SwapHoriz, Straighten } from '@mui/icons-material';
import type { RVViewer } from '../rv-viewer';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import { robotJogOf, type RobotJog } from '../engine/rv-robot-jog';
import { hoverMenuFor, type HoverMenuContext, type HoverMenuEntry, type HoverMenuOptions } from './hover-menu-registry';

/** Command views and pin ownership, loaded only with robot-quick-program. */
export function createRobotJogMenu(viewer: RVViewer, teachArgs: (ctx: HoverMenuContext) => unknown) {
  const registry = hoverMenuFor(viewer);
  const pins = new Map<RobotJog, () => void>();
  let syncing = false;
  const session = (ctx: HoverMenuContext) => {
    if (ctx.viewer !== viewer) return null;
    const robot = viewer.registry?.componentOn<RVRobotIK>(ctx.node, 'RobotIK');
    return robot ? robotJogOf(robot) : null;
  };
  const path = (ctx: HoverMenuContext) => viewer.registry?.getPathForNode(ctx.node);
  // A render evaluates several command views. Enumerate configurations once per
  // registry revision, never once per entry or pointer movement.
  let configSession: RobotJog | null = null, configRevision = -1;
  let config: ReturnType<RobotJog['configurations']> | undefined;
  const configurations = (ctx: HoverMenuContext) => {
    const jog = session(ctx), revision = registry.getSnapshot();
    if (jog !== configSession || revision !== configRevision) {
      configSession = jog; configRevision = revision; config = jog?.configurations();
    }
    return config;
  };
  const configIndex = (ctx: HoverMenuContext) => session(ctx)?.previewedIndex ?? configurations(ctx)?.solutionIndex ?? 0;
  const configValue = (ctx: HoverMenuContext) => `${configIndex(ctx) + 1}/${configurations(ctx)?.solutionCount ?? 0}`;
  const next = <T,>(values: readonly T[], current: T) => values[(values.indexOf(current) + 1) % values.length];
  const available = (ctx: HoverMenuContext) => !!session(ctx);
  const jogArgs = (ctx: HoverMenuContext) => ({ robotPath: path(ctx), on: true });
  const entries: HoverMenuEntry[] = [
    { id: 'frame', label: 'Jog frame', icon: Public, group: 'settings', order: 10, keepOpen: true, appliesTo: available,
      valueLabel: ctx => session(ctx)?.frame === 'world' ? 'World' : 'Tool',
      command: { id: 'ik.robot.jog', args: ctx => ({ ...jogArgs(ctx), frame: session(ctx)?.frame === 'world' ? 'tool' : 'world' }) } },
    ...([-1, 1] as const).map(direction => ({
      id: direction < 0 ? 'config-previous' : 'config-next', label: direction < 0 ? 'Previous configuration' : 'Next configuration',
      icon: direction < 0 ? ChevronLeft : ChevronRight, group: 'configuration', order: direction < 0 ? 20 : 21, keepOpen: true,
      appliesTo: (ctx: HoverMenuContext) => available(ctx) && !session(ctx)!.profileActive && (configurations(ctx)?.solutionCount ?? 0) > 1,
      valueLabel: direction < 0 ? configValue : undefined,
      command: { id: 'ik.robot.previewConfiguration', args: (ctx: HoverMenuContext) => {
        const set = configurations(ctx)!;
        return { robotPath: path(ctx), solutionIndex: (configIndex(ctx) + direction + set.solutionCount) % set.solutionCount, expected: set.expected };
      } },
    })),
    { id: 'switch', label: 'Switch configuration', shortLabel: 'Switch', icon: SwapHoriz, group: 'configuration', order: 22, keepOpen: true,
      appliesTo: ctx => available(ctx) && !session(ctx)!.profileActive && session(ctx)!.previewedIndex !== null
        && session(ctx)!.previewedIndex !== configurations(ctx)?.solutionIndex,
      command: { id: 'ik.robot.switchConfiguration', args: ctx => ({ robotPath: path(ctx), solutionIndex: session(ctx)!.previewedIndex,
        expected: configurations(ctx)!.expected }) } },
    { id: 'linear-step', label: 'Linear step', icon: Straighten, group: 'settings', order: 30, keepOpen: true, appliesTo: available,
      valueLabel: ctx => session(ctx)!.settings.stepMm ? `${session(ctx)!.settings.stepMm} mm` : 'cont.',
      command: { id: 'ik.robot.jog', args: ctx => ({ ...jogArgs(ctx), stepMm: next([0, 1, 10, 100], session(ctx)!.settings.stepMm) }) } },
    { id: 'angular-step', label: 'Angular step', icon: RotateRight, group: 'settings', order: 31, keepOpen: true, appliesTo: available,
      valueLabel: ctx => session(ctx)!.settings.stepDeg ? `${session(ctx)!.settings.stepDeg}°` : 'cont.',
      command: { id: 'ik.robot.jog', args: ctx => ({ ...jogArgs(ctx), stepDeg: next([0, 1, 5, 15], session(ctx)!.settings.stepDeg) }) } },
    { id: 'speed', label: 'Jog speed', icon: Speed, group: 'settings', order: 32, keepOpen: true, appliesTo: available,
      valueLabel: ctx => session(ctx)!.settings.speedPercent === null ? 'max' : `${session(ctx)!.settings.speedPercent} %`,
      command: { id: 'ik.robot.jog', args: ctx => ({ ...jogArgs(ctx), speedPercent: next([null, 100, 50, 25, 10], session(ctx)!.settings.speedPercent) }) } },
    { id: 'home', label: 'Home', icon: Home, group: 'motion', order: 40, keepOpen: true, appliesTo: available,
      command: { id: 'ik.robot.goTo', args: ctx => ({ robotPath: path(ctx), home: true }) } },
    { id: 'teach', label: 'Teach point', tooltip: 'Teach: add the current robot pose as a new point', icon: MyLocation, group: 'program', order: 50, keepOpen: true, appliesTo: available,
      command: { id: 'ik.robot.teach', args: teachArgs } },
    { id: 'end', label: 'End jog', shortcut: 'J', icon: Stop, group: 'motion', order: 60, primary: true, state: () => 'active', appliesTo: available,
      command: { id: 'ik.robot.jog', args: ctx => ({ robotPath: path(ctx), on: false }) } },
  ];
  const options: HoverMenuOptions = {
    title: ctx => available(ctx) ? `${ctx.node.name} · Jog` : undefined,
    identity: ctx => available(ctx) ? { name: ctx.node.name, kind: 'Robot (Jog)' } : undefined,
    anchor: ctx => available(ctx) ? ctx.node : undefined,
  };
  const sync = () => {
    if (syncing) return;
    syncing = true;
    try {
      const active = new Set<RobotJog>();
      for (const { instance: robot } of viewer.registry?.getAll<RVRobotIK>('RobotIK') ?? []) {
        const jog = robotJogOf(robot), robotPath = viewer.registry?.getPathForNode(robot.node);
        if (!jog || !jog.present() || !robotPath) continue;
        active.add(jog);
        if (pins.has(jog)) continue;
        const releasePin = registry.pinContext(jog, { viewer, node: robot.node, contentNode: robot.node, mesh: robot.node,
          nodePath: robotPath, nodeType: 'RobotIK', pointer: { x: 0, y: 0 }, hitPoint: null }, { providers: ['robot-jog'] });
        const offRelease = jog.onRelease(() => { pins.delete(jog); releasePin(); });
        pins.set(jog, () => { offRelease(); releasePin(); });
      }
      for (const [jog, release] of pins) if (!active.has(jog)) { pins.delete(jog); release(); }
    } finally { syncing = false; }
  };
  const clear = () => {
    // Releases notify synchronously. Suppress nested syncs, but let the next
    // notification re-pin sessions that survived the document/target change.
    const wasSyncing = syncing; syncing = true;
    try {
      const releases = [...pins.values()]; pins.clear();
      releases.forEach(release => release());
      config = undefined; configSession = null; configRevision = -1;
    } finally { syncing = wasSyncing; }
  };
  return { entries, options, sync, clear };
}
