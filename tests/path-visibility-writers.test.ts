// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2585 9.2 (integration): `PathVisual.setVisibility` is the ONE writer of `.visible`
 * on the drawn line, triads and ring (gate `path.visual`). Switching the Robot paths
 * category off and on, a selection change and the point markers' `syncPaths()` leave a
 * line that DrawPath hides hidden; `syncPaths()` no longer writes the drawn objects.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { frame, ikPathOf, pathVisualOf, pathVisualWorld, visualOf, type PathWorld } from './helpers/path-visual-world';
import { setOverlayVisible } from '../src/core/overlay-visibility-store';
import { drawnRobotPathLines, robotTools } from '../src/core/engine/rv-robot-tools-port';

const worlds: PathWorld[] = [];
afterEach(() => { setOverlayVisible('robot-paths', true); worlds.splice(0).forEach(w => w.h.dispose()); vi.unstubAllGlobals(); });

describe('path visibility writers (plan-2585 9.2)', () => {
  it('category off/on, selection change and syncPaths keep a DrawPath-hidden line hidden', async () => {
    const world = await pathVisualWorld(2); worlds.push(world);
    const path = ikPathOf(world), visual = pathVisualOf(world), view = visualOf(world);
    frame(world);
    const drawn = [visual.line!, visual.triads.line, visual.ring.line];
    expect(drawn.some(o => drawnRobotPathLines.has(o))).toBe(false);
    expect(visual.line!.visible).toBe(true); expect(visual.triads.line.visible).toBe(true);
    path.DrawPath = false; frame(world);
    expect(visual.line!.visible).toBe(false); expect(visual.triads.line.visible).toBe(true);
    setOverlayVisible('robot-paths', false);
    expect(drawn.map(o => o.visible)).toEqual([false, false, false]);
    expect(view.markers.every(m => !m.root.visible)).toBe(true);
    setOverlayVisible('robot-paths', true);
    expect(visual.line!.visible).toBe(false);
    expect(visual.triads.line.visible).toBe(true);
    expect(view.markers.every(m => m.root.visible)).toBe(true);
    // A selection change and the markers' own sync do not resurrect the line.
    world.viewer.selectionManager.select(world.viewer.registry!.getPathForNode(world.robots[0].node)!);
    frame(world);
    robotTools.current!.pointMarkers.syncPaths();
    expect(visual.line!.visible).toBe(false);
    world.viewer.selectionManager.clear?.(); frame(world);
    robotTools.current!.pointMarkers.syncPaths();
    expect(visual.line!.visible).toBe(false);
    path.DrawPath = true; frame(world);
    expect(visual.line!.visible).toBe(true);
  }, 180_000);

  it('DrawTargets off hides points, dots and labels; the category switch does not bring them back', async () => {
    const world = await pathVisualWorld(2); worlds.push(world);
    const path = ikPathOf(world), visual = pathVisualOf(world), view = visualOf(world);
    path.DrawTargets = false; frame(world);
    const hidden = () => [visual.triads.line.visible, ...view.markers.map(m => m.root.visible), ...view.labels.map(l => l.root.visible)];
    expect(hidden().every(v => !v)).toBe(true);
    setOverlayVisible('robot-paths', false); setOverlayVisible('robot-paths', true);
    robotTools.current!.pointMarkers.syncPaths();
    expect(hidden().every(v => !v)).toBe(true);
    expect(visual.line!.visible).toBe(true);
  }, 180_000);
});
