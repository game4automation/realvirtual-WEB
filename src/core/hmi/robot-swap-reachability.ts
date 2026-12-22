// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';
import type { RVIKPath } from '../engine/rv-ik-path';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import { robotReachCacheFor } from '../engine/rv-robot-reach-cache';
import { getActiveAssetContext } from '../editor/active-asset-store';
import { getSceneStore } from './scene/scene-store-ref';
import { commandRegistry } from './rv-command-registry';
import { robotReachArrivalProbes } from './robot-reach-command';
import type { ReachProbeMemo } from '../../plugins/mcp-bridge/rv-mcp-robot-check';

/** Only socket robots participate; ordinary authored/placed robots keep explicit checks. */
function inSocket(robot: RVRobotIK): boolean {
  for (let node: Object3D | null = robot.node; node; node = node.parent) {
    if (node.userData.realvirtual?.AssetSocket) return true;
  }
  return false;
}

/** Owned by the lazy robot feature. Like P4, history/rollback arrivals wait for
 * the document busy span, one deferred turn, scene readiness and the swap guard.
 * No scene reads in installation, polling, transaction participation or document ops. */
export function watchRobotSwapReachability(viewer: RVViewer): () => void {
  const cache = robotReachCacheFor(viewer);
  const arrivals = new Map<RVIKPath, { robot: RVRobotIK; controller: AbortController }>();
  let disposed = false, generation = 0, timer: ReturnType<typeof setTimeout> | undefined;
  let offDocument: (() => void) | undefined;
  const document = () => {
    const asset = getActiveAssetContext();
    return asset?.viewer === viewer ? asset.doc.document : getSceneStore()?.document;
  };
  const cancelSchedule = () => {
    generation++; offDocument?.(); offDocument = undefined;
    clearTimeout(timer); timer = undefined;
  };
  const forget = (path: RVIKPath) => {
    arrivals.get(path)?.controller.abort(); cache.cancel(path); arrivals.delete(path);
  };
  const removed = (root: Object3D) => {
    for (const [path, arrival] of arrivals) {
      for (let node: Object3D | null = arrival.robot.node; node; node = node.parent) {
        if (node === root) { forget(path); break; }
      }
    }
  };
  const reset = () => { cancelSchedule(); for (const path of arrivals.keys()) forget(path); };
  const scan = () => {
    const registry = viewer.registry;
    if (!registry) return;
    const paths = registry.getAll<RVIKPath>('IKPath').map(row => row.instance);
    const present = new Set(paths);
    const probes = new Map<RVRobotIK, ReachProbeMemo>();
    for (const path of arrivals.keys()) if (!present.has(path)) forget(path);
    cache.prune(viewer.scene ?? viewer.currentModelRoot);
    for (const path of paths) {
      const robot = path.robot;
      if (!robot || !inSocket(robot)) { forget(path); continue; }
      // Object identity distinguishes undo/reload instances and equal ids in different occurrences.
      if (arrivals.get(path)?.robot === robot) continue;
      forget(path);
      const pathPath = registry.getPathForNode(path.node);
      if (!pathPath) continue;
      const controller = new AbortController();
      let memo = probes.get(robot);
      if (!memo) { memo = new Map(); probes.set(robot, memo); }
      robotReachArrivalProbes.set(controller.signal, memo);
      arrivals.set(path, { robot, controller });
      void commandRegistry.execute('ik.path.check', { pathPath, reachabilityOnly: true }, {
        viewer, origin: 'signal', signal: controller.signal,
        isCurrent: () => !disposed && !controller.signal.aborted && viewer.registry === registry && path.robot === robot
          && !document()?.busy && !viewer.placements.socketSwapInProgress,
      }).then(result => {
        // A transaction can start while query code loads. Wait for its busy span
        // before retrying an arrival whose numerical query never ran.
        if (!result.ok && result.kind === 'stale' && !disposed && !controller.signal.aborted
          && arrivals.get(path)?.controller === controller && viewer.registry === registry && path.robot === robot) {
          forget(path); settled();
        }
        if (!result.ok && result.kind !== 'stale' && !controller.signal.aborted) {
          console.warn('[robot] automatic reachability check failed', result.reason);
        }
      }).catch(error => { if (!controller.signal.aborted) console.warn('[robot] automatic reachability check failed', error); })
        .finally(() => robotReachArrivalProbes.delete(controller.signal));
    }
  };
  const settled = () => {
    cancelSchedule();
    const current = generation, observed = document();
    const schedule = () => {
      if (disposed || current !== generation || observed?.busy) return;
      offDocument?.(); offDocument = undefined;
      timer = setTimeout(() => {
        timer = undefined;
        void viewer.whenSceneReady().then(() => {
          if (disposed || current !== generation || observed !== document()) return;
          if (observed?.busy) { settled(); return; }
          if (!viewer.placements.socketSwapInProgress) scan();
        }).catch(error => { if (!disposed && current === generation) console.warn('[robot] reachability arrival did not settle', error); });
      }, 0);
    };
    if (observed?.busy) offDocument = observed.subscribe(schedule);
    else schedule();
  };
  const offs = [viewer.on('layout-content-added', settled), viewer.on('placements-materialized', settled),
    viewer.on('socket-swap-completed', settled), viewer.on('layout-content-removed', ({ root }) => { removed(root); settled(); }),
    viewer.on('model-cleared', reset)];
  return () => { disposed = true; reset(); for (const off of offs) off(); };
}
