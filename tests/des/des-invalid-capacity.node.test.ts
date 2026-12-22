// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { clearAllProblems, getProblems } from '../../src/core/hmi/problems-store';
import { runnerFixture } from './runner-fixture';

afterEach(() => { vi.restoreAllMocks(); clearAllProblems(); });

it.each([
  ['Station', 0], ['Station', 0.5], ['Station', Infinity],
  ['Storage', 0], ['Storage', 0.5], ['Storage', Infinity],
] as const)('9.22 rejects %s capacity %s before adding a live instance and reports a Problem', (type, MaxCapacity) => {
  clearAllProblems();
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const scene = new Scene();
  const node = new Object3D(); node.name = `Invalid${type}`;
  node.userData.realvirtual = { [type]: { MaxCapacity } };
  scene.add(node);
  const f = runnerFixture(scene);
  expect.soft(getProblems().some(p => p.code === 'des-invalid-capacity')).toBe(true);
  expect.soft(f.runner.liveInstances.some(i => i.adapter.node === node)).toBe(false);
  expect(node.userData.realvirtual[type].MaxCapacity).toBe(MaxCapacity);
  expect(error).not.toHaveBeenCalled();
});
