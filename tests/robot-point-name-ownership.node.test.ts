// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { createMotionTargetNames, createRobotPointNames } from '../src/core/engine/rv-robot-point-names';
import { drawnRobotPoints, robotTools } from '../src/core/engine/rv-robot-tools-port';
import { registerIKPointBindingProvider, notifyIKPointBindingChanged } from '../src/core/engine/rv-ik-point-binding';
import type { RVViewer } from '../src/core/rv-viewer';
import type { GizmoHandle } from '../src/core/engine/rv-gizmo-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
const off: (() => void)[] = [];
afterEach(() => { off.splice(0).reverse().forEach(fn => fn()); vi.unstubAllGlobals(); });
it.each([false, true])('draws exactly one PLC name for an IK/PLC point, regardless of name sync order (IK first=%s)', ikFirst => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointBinding']);
  const scene = new Scene(), point = new Object3D(), path = new Object3D(); point.name = 'Home'; scene.add(point, path);
  point.userData.realvirtual = { MotionTarget: { Variable: 'P_Home' } }; path.userData.realvirtual = { IKPath: {} };
  const handles = new Map<GizmoHandle, string>();
  const marker = { root: new Object3D() } as GizmoHandle; scene.add(marker.root);
  drawnRobotPoints.set(marker, { node: point, path, robot: scene }); off.push(() => { drawnRobotPoints.delete(marker); });
  const previous = robotTools.current;
  robotTools.current = { ...previous, pointNames: createRobotPointNames } as NonNullable<typeof previous>; off.push(() => { robotTools.current = previous; });
  let variable = 'P_Home'; off.push(registerIKPointBindingProvider({ robot: () => null, status: () => ({ variable, group: '' }) }));
  const viewer = { scene, registry: new NodeRegistry(), gizmoManager: { create: (_node: Object3D, options: { text: string }) => {
    const root = new Object3D(); scene.add(root);
    const handle = { root, update: (next: { text: string }) => handles.set(handle, next.text), dispose: () => { handles.delete(handle); root.removeFromParent(); } } as unknown as GizmoHandle;
    handles.set(handle, options.text); return handle;
  } } } as unknown as RVViewer;
  const ik = createRobotPointNames(viewer, [point], [marker], 'robot-paths'), motion = createMotionTargetNames(viewer, [point], [marker], 'robot-paths');
  off.push(() => { ik.dispose(); motion.dispose(); });
  const sync = () => { if (ikFirst) { ik.sync(); motion.sync(); } else { motion.sync(); ik.sync(); } };
  sync(); expect([...handles.values()]).toEqual(['P_Home']);
  variable = 'P_Renamed'; point.userData.realvirtual.MotionTarget.Variable = variable; notifyIKPointBindingChanged(); sync();
  expect([...handles.values()]).toEqual(['P_Renamed']);
  // With no IK marker, a MotionTarget owns its Variable/name glyph, with no ordinal.
  drawnRobotPoints.delete(marker); ik.dispose(); motion.sync(); expect([...handles.values()]).toEqual(['P_Renamed']);
  point.userData.realvirtual.MotionTarget.Variable = ''; motion.sync(); expect([...handles.values()]).toEqual(['Home']);
});
