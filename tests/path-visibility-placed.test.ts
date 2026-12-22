// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2585 9.7 / F7 (LOP #661) through the real visualizer (gate `path.visual`): paths of PLACED
 * content are drawn only while their robot, path or a point is selected; an inactive sample is
 * never drawn. Two placed robots of the planner world: nothing selected -> both hidden; the
 * placement of one selected -> only its path; deselect -> hidden again.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { robotHoverWorld } from './helpers/robot-hover-world';
import { robotTools } from '../src/core/engine/rv-robot-tools-port';
import { registerOwnProgramProvider, resetOwnProgramForTests } from '../src/core/engine/rv-robot-own-program';
import { inPlacedContent } from '../src/core/hmi/rv-ikpath-role-rule';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import type { PathVisual } from '../src/core/engine/rv-path-visual';
import type { IKPathVisualizerPlugin } from '../src/plugins/ik-path-visualizer-plugin';

type World = Awaited<ReturnType<typeof robotHoverWorld>>;
const worlds: World[] = [];
const cleanups: Array<() => void> = [];
afterEach(() => { cleanups.splice(0).forEach(fn => fn()); worlds.splice(0).forEach(w => w.h.dispose()); resetOwnProgramForTests(); vi.unstubAllGlobals(); });

async function placedWorld(): Promise<World> {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['path.visual']);
  const w = await robotHoverWorld('planner', false, true, 1); worlds.push(w); return w;
}
const visualizer = (w: World) => w.viewer.getPlugin<IKPathVisualizerPlugin>('ik-path-visualizer') as unknown as { shown: Map<RVIKPath, object>; onRender(): void };
const frame = (w: World) => { w.viewer.scene.updateMatrixWorld(true); visualizer(w).onRender(); };
function drawn(w: World, path: RVIKPath): PathVisual {
  const key = visualizer(w).shown.get(path)!;
  return (robotTools.current!.pointTriads as unknown as { paths: Map<object, { visual: PathVisual }> }).paths.get(key)!.visual;
}
const shown = (v: PathVisual) => [v.line!.visible, v.triads.line.visible];

describe('paths of placed content (plan-2585 F7, LOP #661)', () => {
  it('drawn only while their robot, path or point is selected', async () => {
    const w = await placedWorld();
    const paths = w.viewer.registry!.getAll<RVIKPath>('IKPath').map(e => e.instance);
    expect(paths).toHaveLength(2);
    // Both robots are placed content of the planner layout.
    for (const p of paths) expect(inPlacedContent(w.viewer.registry!, p.node), w.viewer.registry!.getPathForNode(p.node) ?? '').toBe(true);
    w.viewer.selectionManager.clear?.(); frame(w);
    const input = { inPlacedContent: false, selectedTouches: false, categoryVisible: true, drawPath: true, drawTargets: true,
      sampleInactive: false, running: false };
    const sources = (robotTools.current!.pointTriads as unknown as { paths: Map<object, { source: { visibility(o: typeof input): typeof input } }> }).paths;
    expect(sources.get(visualizer(w).shown.get(paths[0])!)!.source.visibility({ ...input })).toMatchObject({ inPlacedContent: true, selectedTouches: false });
    // The block's own state after the frame: not disposed, rule V applied.
    const state = drawn(w, paths[0]) as unknown as { disposed: boolean; vis: object };
    expect({ disposed: state.disposed, vis: state.vis }).toEqual({ disposed: false, vis: { line: false, points: false, labels: false, ring: false } });
    for (const p of paths) expect(shown(drawn(w, p))).toEqual([false, false]);
    // Select the first robot's node: its path shows, the other stays hidden.
    const [one, two] = paths;
    w.viewer.selectionManager.select(w.viewer.registry!.getPathForNode(one.robot!.node)!); frame(w);
    expect(shown(drawn(w, one))).toEqual([true, true]);
    expect(shown(drawn(w, two))).toEqual([false, false]);
    // A point of the second path selects that one instead.
    w.viewer.selectionManager.select(w.viewer.registry!.getPathForNode(two.targets[0].node)!); frame(w);
    expect(shown(drawn(w, one))).toEqual([false, false]);
    expect(shown(drawn(w, two))).toEqual([true, true]);
    w.viewer.selectionManager.clear?.(); frame(w);
    for (const p of paths) expect(shown(drawn(w, p))).toEqual([false, false]);
  }, 180_000);

  it('an inactive sample is never drawn, not even selected', async () => {
    const w = await placedWorld();
    const [one] = w.viewer.registry!.getAll<RVIKPath>('IKPath').map(e => e.instance);
    one.Role = 'Sample';
    cleanups.push(registerOwnProgramProvider(() => true));
    expect(robotTools.current!.sample!.state(one)).toBe('inactive');
    w.viewer.selectionManager.select(w.viewer.registry!.getPathForNode(one.robot!.node)!); frame(w);
    expect(shown(drawn(w, one))).toEqual([false, false]);
    expect(drawn(w, one).ring.line.visible).toBe(false);
  }, 180_000);
});
