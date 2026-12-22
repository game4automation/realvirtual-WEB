// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it } from 'vitest';
import { identified, robotPlacementFixture } from './helpers/robot-placement-fixture';
import { resolveIKPathTarget } from '../src/core/engine/rv-ik-path-target';
import { resolveAxisDrivesFromNode, type RVIKPath } from '../src/core/engine/rv-ik-path';
import type { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { clearIkProblems, getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';

afterEach(() => resetProblemsForTests());

it.each(['dead', 'wrong component', 'suffix', 'web path', 'Unity path', 'address'])(
  'reads membership, axes and grip from their own file (%s)', async mode => {
    const ref = (componentType: string, id: string, path: string) => {
      const metadata = { type: 'ComponentReference', componentType };
      if (mode === 'address') return { ...metadata, address: '#' + id };
      if (mode === 'dead' || mode === 'wrong component') {
        return { ...metadata, address: mode === 'dead' ? '#gone' : '#tcp', path };
      }
      return { ...metadata, path: mode === 'suffix' ? path.split('/').pop()! : path };
    };
    const f = await robotPlacementFixture(true, true, false, tree => {
      const raw = tree.userData.realvirtual;
      if (mode === 'web path') raw.idVersion = 1;
      raw.RobotIK.Axis[1] = ref('Drive', 'axis-1', 'A1/A2');
      const path = tree.getObjectByName('Path')!;
      path.userData.realvirtual.IKPath.Path = [ref('IKTarget', 'target', 'Path/Target')];
      const target = tree.getObjectByName('Target')!;
      target.userData.realvirtual.IKTarget.gripTarget = ref('Grip', 'grip', 'Path/Hand');
      path.add(identified('Hand', 'grip', { Grip: {} }));
    });
    try {
      const { registry } = f, valid = mode === 'address' || mode === 'Unity path';
      for (const [i, occurrence] of f.occurrences.entries()) {
        const node = (id: string) => registry.getNodeByAddress(id, occurrence)!;
        const path = registry.componentOn<RVIKPath>(node('path'), 'IKPath')!;
        const target = registry.componentOn<RVIKTarget>(node('target'), 'IKTarget')!;
        const grip = registry.componentOn(node('grip'), 'Grip');
        expect(grip).toBeTruthy();
        const rawRef = path.node.userData.realvirtual.IKPath.Path[0];
        expect(resolveIKPathTarget(registry, path.node, rawRef)).toBe(valid ? target : null);
        path.rebuildTargets(registry);
        expect(path.targets.includes(target)).toBe(valid);
        target.refreshGrip(registry);
        expect(target.gripTarget).toBe(valid ? grip : null);
        const axes = resolveAxisDrivesFromNode(registry, f.robots[i].node);
        expect(axes).toHaveLength(valid ? 6 : 5);
        expect(axes.some(d => d.node === node('axis-1'))).toBe(valid);
        if (mode === 'web path' && i === 1) {
          target.node.userData.realvirtual.IKTarget.gripTarget = { type: 'ComponentReference', componentType: 'Grip', address: '#grip' };
          target.refreshGrip(registry);
          expect(target.gripTarget).toBe(grip);
          const robot = f.robots[i].node;
          robot.userData.realvirtual.RobotIK.Axis[1] = { type: 'ComponentReference', componentType: 'Drive', address: '#axis-1' };
          expect(resolveAxisDrivesFromNode(registry, robot)).toHaveLength(6);
          for (const owner of [target.node, robot]) {
            expect(getProblems().some(p => p.code === 'robot-reference-path' && p.nodePath === registry.getPathForNode(owner))).toBe(false);
          }
        }
      }
      if (mode === 'web path') {
        const errors = getProblems().filter(p => p.severity === 'error' && p.code === 'robot-reference-path');
        for (const field of ['IKPath.Path', 'RobotIK.Axis', 'IKTarget.gripTarget']) {
          expect(errors.some(p => p.detail?.includes(field))).toBe(true);
        }
      }
    } finally { f.dispose(); }
  },
);

it('retires corrected references without clearing sibling entries or another placement', async () => {
  const f = await robotPlacementFixture(true, true, false, tree => {
    tree.userData.realvirtual.idVersion = 1;
    const path = tree.getObjectByName('Path')!;
    path.userData.realvirtual.IKPath.Path = ['Path/Target', 'Path/Other'].map(path => ({
      type: 'ComponentReference', componentType: 'IKTarget', path,
    }));
  });
  try {
    const { registry } = f;
    const paths = f.occurrences.map(occurrence =>
      registry.componentOn<RVIKPath>(registry.getNodeByAddress('path', occurrence)!, 'IKPath')!);
    // Count only findings from the two live occurrences, independent of the source bake.
    resetProblemsForTests();
    const errors = () => getProblems().filter(p => p.code === 'robot-reference-path');
    for (const path of paths) path.rebuildTargets(registry);
    expect(errors()).toHaveLength(4);

    const [first, second] = paths;
    const raw = first.node.userData.realvirtual.IKPath;
    raw.Path = [{ type: 'ComponentReference', componentType: 'IKTarget', address: '#target' }, raw.Path[1]];
    first.rebuildTargets(registry);
    expect(first.targets).toHaveLength(1);
    expect(errors().filter(p => p.nodePath === registry.getPathForNode(first.node)))
      .toMatchObject([{ detail: expect.stringContaining('Path/Other') }]);

    raw.Path.pop();
    first.rebuildTargets(registry);
    expect(errors().map(p => p.nodePath)).toEqual(Array(2).fill(registry.getPathForNode(second.node)));
    clearIkProblems();
    expect(errors()).toHaveLength(0);
  } finally { f.dispose(); }
});
