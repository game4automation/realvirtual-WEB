// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { Mesh, MeshBasicMaterial } from 'three';
import { pointKindRig } from './helpers/point-kind-rig';
import type { RobotPointGizmo } from '../src/core/engine/rv-robot-tools-types';
import { POINT_UNREACHABLE_TINT } from '../src/core/engine/rv-path-colors';
const cleanup: (() => void)[] = [];
afterEach(() => { cleanup.splice(0).forEach(off => off()); vi.unstubAllGlobals(); });
it.each([true, false])('uses the real editor and shared gizmo; accepted=%s', async accepted => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']);
  const r = pointKindRig(); cleanup.push(r.dispose); r.setAccepted(accepted);
  const canvas = document.createElement('canvas');
  Object.defineProperty(canvas, 'getBoundingClientRect', { value: () => new DOMRect(0, 0, 400, 400) });
  Object.assign(r.viewer.renderer, { domElement: canvas });
  r.selectPoint();
  const pg = r.plugin.gizmo as RobotPointGizmo;
  const g = pg.gizmo as unknown as { beginDrag(e: PointerEvent, h: string): void; _onPointerMove(e: PointerEvent): void; _onPointerUp(e: PointerEvent): void };
  const ev = (type: string, x: number) => new PointerEvent(type, { pointerId: 1, button: 0, clientX: x, clientY: 200 });
  const before = r.node.position.clone(); r.setReachable(false);
  g.beginDrag(ev('pointerdown', 200), 'center'); g._onPointerMove(ev('pointermove', 260));
  let red = 0; r.scene.traverse(o => { const m = (o as Mesh).material as MeshBasicMaterial; if (m?.color?.getHex() === POINT_UNREACHABLE_TINT) red++; });
  expect(red).toBeGreaterThan(0); expect(r.adapter.solve).toHaveBeenCalled();
  g._onPointerUp(ev('pointerup', 260)); await new Promise(resolve => setTimeout(resolve, 0));
  expect(r.commit).toHaveBeenCalledTimes(1);
  expect(r.node.position.equals(before)).toBe(!accepted);
  expect(r.node.userData.realvirtual ?? {}).not.toHaveProperty('IKTarget');
});
