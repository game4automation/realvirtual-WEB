// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { Matrix4, Object3D } from 'three';
import { requestToolChange, readToolWorldMatrix, authoredToolPoseExportView, registerRobotToolChangePort } from '../src/core/engine/rv-robot-tool-change-port';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';

afterEach(() => vi.unstubAllGlobals());
it.each([{ gates: [] }, { gates: ['robot.toolSocket'] }])('Community/inactive runtime refuses changes explicitly (gates=$gates)', ({ gates }) => {
  vi.stubGlobal('__RV_RELEASED_GATES__', gates);
  expect(requestToolChange({ node: new Object3D() } as RVRobotIK, new Object3D(), 'take'))
    .toEqual({ ok: false, code: 'tool-change-unavailable' });
});
it('composes current frozen-local transforms without writing scene matrices, and exports independent views', () => {
  const root = new Object3D(), child = new Object3D(); root.add(child);
  child.position.set(.1, .2, .3); child.updateMatrix(); child.matrixAutoUpdate = false;
  root.position.set(1, 2, 3);
  const before = root.matrix.elements.slice(), childBefore = child.matrixWorld.elements.slice();
  expect(readToolWorldMatrix(child, new Matrix4()).elements.slice(12, 15)).toEqual([1.1, 2.2, 3.3]);
  expect(root.matrix.elements).toEqual(before); expect(child.matrixWorld.elements).toEqual(childBefore);
  // No runtime registered (Community / feature inactive): the live tree goes out unchanged.
  expect(authoredToolPoseExportView(root)).toBe(root);
  const off = registerRobotToolChangePort({
    change: () => null, transformOf: () => null, authoredPoseOf: () => null, refresh() {}, reset() {},
  });
  const view = authoredToolPoseExportView(root); off(); expect(view).not.toBe(root); view.position.x = 42; view.children[0].matrix.identity(); view.updateMatrixWorld(true);
  expect(root.position.x).toBe(1); expect(child.matrix.elements[12]).toBe(.1); expect(child.parent).toBe(root);
});
