// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Euler, Quaternion, Vector3 } from 'three';
import { resolveRobotPoint } from '../../core/hmi/robot-path-command-resolution';
import { eulerFromMatrix } from '../../core/hmi/robot-point-pose';
import { externalAxisOf } from '../../core/engine/rv-external-axis-link';
import type { RVViewer } from '../../core/rv-viewer';
import { pointConfigurationOf, type RecordedIkConfiguration } from '../../core/engine/rv-ik-arm-configuration';
import { clearProblem, reportProblem } from '../../core/hmi/problems-store';
import type { NodeTransform } from '../../core/editor/rv-asset-ops';

const poseCommands = new Set(['editor.transform', 'editor.zeroPosition', 'editor.rotate90', 'editor.toGround']);

/** A single point move records the resolved target, also when triggered by a relative editor command. */
export function recordedPointPose(command: string, args: Record<string, unknown>, viewer?: RVViewer, value?: unknown): {
  command: string; args: Record<string, unknown>; ikConfigurations?: RecordedIkConfiguration[];
} {
  if (!poseCommands.has(command)) return { command, args };
  const paths = typeof args.path === 'string' ? [args.path] : Array.isArray(args.paths) ? args.paths
    : typeof args.paths === 'string' ? args.paths.split(/[,\n]/).map(p => p.trim()).filter(Boolean) : [];
  if (paths.length !== 1 || typeof paths[0] !== 'string') return { command, args };
  const path = paths[0], node = viewer?.registry?.getNode(path);
  if (!node?.userData?.realvirtual?.IKTarget) return { command, args };
  const deg = 180 / Math.PI;
  if (command !== 'editor.transform') {
    const transforms = (value as { transforms?: { path: string; transform: NodeTransform }[] } | undefined)?.transforms;
    const target = transforms?.length === 1 && transforms[0].path === path ? transforms[0].transform : undefined;
    // A relative command without a committed target must never capture a later live pose.
    if (!target) return { command, args };
    const e = new Euler().setFromQuaternion(new Quaternion().fromArray(target.quaternion), 'XYZ');
    args = { path, px: target.position[0], py: target.position[1], pz: target.position[2],
      rx: e.x * deg, ry: e.y * deg, rz: e.z * deg, sx: target.scale[0], sy: target.scale[1], sz: target.scale[2] };
  }
  // A committed point has a more specific replay command. Record its full-precision
  // authored world pose and joints, never a volatile editor selection or branch id.
  const registry = viewer?.registry, address = registry?.getAddressForNode?.(node);
  const hit = address && registry ? resolveRobotPoint(registry, address) : undefined;
  if (registry && hit && !('error' in hit)) {
    const pathPath = registry.getAddressForNode(hit.ikPath.node);
    const angles = hit.target.AxisPos;
    const q = new Quaternion().setFromEuler(new Euler(Number(args.rx) / deg, Number(args.ry) / deg, Number(args.rz) / deg, 'XYZ'));
    const matches = [args.px, args.py, args.pz].every((v, i) =>
      typeof v === 'number' && Math.abs(v - node.position.getComponent(i)) <= 1e-9) && Math.abs(q.dot(node.quaternion)) >= 1 - 1e-9;
    if (pathPath && matches && hit.target.hasReplayAngles(hit.robot.getAxisDrives().length)) {
      node.updateWorldMatrix(true, false);
      const mm = hit.target.ExternalAxisPos;
      return { command: 'ik.target.set', args: {
        targetPath: hit.address, pathPath, index: hit.ikPath.targets.indexOf(hit.target),
        positionJson: JSON.stringify(new Vector3().setFromMatrixPosition(node.matrixWorld).toArray()),
        rotationJson: JSON.stringify(eulerFromMatrix(node.matrixWorld)), frozenAngles: [...angles],
        ...(externalAxisOf(hit.robot) ? { railFrozen: { reference: [...angles], startMm: mm, mm,
          mode: hit.target.ExternalAxisMode, angles: [...angles] } } : {}),
      } };
    }
  }
  let configuration = pointConfigurationOf(node);
  if (configuration) {
    const q = new Quaternion().setFromEuler(new Euler(Number(args.rx) / deg, Number(args.ry) / deg, Number(args.rz) / deg, 'XYZ'));
    const expected = [args.px, args.py, args.pz, args.sx, args.sy, args.sz];
    const actual = [...node.position.toArray(), ...node.scale.toArray()];
    if (!expected.every((v, i) => typeof v === 'number' && Math.abs(v - actual[i]) <= 1e-9)
      || Math.abs(q.dot(node.quaternion)) < 1 - 1e-9) configuration = undefined;
  }
  // editor.transform's resolver already captured all TRS values. Do not replace its
  // target with a later UI edit that happens to land before whenIdle resolves.
  return { command: 'editor.transform', args,
    ...(configuration ? { ikConfigurations: [{ path, configuration }] } : {}) };
}

/** Configuration differences are diagnostics; they never refuse or roll back a successful replay. */
export function warnChangedIkConfigurations(recorded: readonly RecordedIkConfiguration[], viewer?: RVViewer): void {
  for (const { path, configuration: before } of new Map(recorded.map(r => [r.path, r])).values()) {
    const node = viewer?.registry?.getNode(path), after = node ? pointConfigurationOf(node) : undefined;
    const id = `macro-replay-ik-configuration-changed:${path}`;
    if (!after || (before.solver === after.solver && before.branch === after.branch)) { clearProblem(id); continue; }
    reportProblem({ id, code: 'macro-replay-ik-configuration-changed', severity: 'warning',
      title: 'Robot point configuration changed during macro replay',
      detail: `Point "${path}" was recorded with ${before.solver} branch ${before.branch} and replayed with ${after.solver} branch ${after.branch}. The target pose was applied and replay continues.`,
      nodePath: path, componentType: 'IKTarget' });
  }
}
