// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect } from 'vitest';
import { Object3D } from 'three';
import { assertSocketLeafOp } from '../src/core/editor/rv-socket-leaf-preflight';
import type { RvAssetOp } from '../src/core/ops/rv-unified-ops';

/**
 * Regression: cloning an MU that carries a BoxCollider threw "Maximum call stack size
 * exceeded". The collider display adds UNNAMED runtime children; the preflight walked
 * children by name, `Part/` + '' resolved back to `Part`, and the walk never ended.
 */
describe('socket-leaf preflight — unnamed runtime children', () => {
  function scene() {
    const root = new Object3D(); root.name = 'Model';
    const part = new Object3D(); part.name = 'Part'; root.add(part);
    const named = new Object3D(); named.name = '_Shape'; part.add(named);
    // Two unnamed runtime helpers, as the collider display of an MU adds them.
    part.add(new Object3D()); part.add(new Object3D());
    // Path resolution like the registry: a trailing empty segment resolves to the parent.
    const resolve = (path: string): Object3D | null => {
      let node: Object3D | null = root;
      for (const seg of path.split('/').filter(Boolean)) {
        node = node?.children.find((c) => c.name === seg) ?? null;
      }
      return node;
    };
    return { root, resolve };
  }

  it('clones a node with unnamed runtime children without recursing forever', () => {
    const { root, resolve } = scene();
    const op = { kind: 'cloneNode', id: 'op-1', sourcePath: 'Part', nodePath: 'Part_2' } as unknown as RvAssetOp;
    expect(() => assertSocketLeafOp(op, resolve, root)).not.toThrow();
  });

  it('still refuses a child under a declared socket inside a cloned subtree', () => {
    const { root, resolve } = scene();
    const op = {
      kind: 'composite', id: 'op-2',
      ops: [
        { kind: 'cloneNode', id: 's1', sourcePath: 'Part', nodePath: 'Part_2' },
        { kind: 'addComponent', id: 's2', nodePath: 'Part_2/_Shape', componentType: 'AssetSocket' },
      ],
    } as unknown as RvAssetOp;
    // `_Shape` has no named children, so declaring it a socket is allowed …
    expect(() => assertSocketLeafOp(op, resolve, root)).not.toThrow();
    // … but declaring the copied `Part_2` (which has the named child `_Shape`) is refused.
    const bad = {
      kind: 'composite', id: 'op-3',
      ops: [
        { kind: 'cloneNode', id: 's1', sourcePath: 'Part', nodePath: 'Part_2' },
        { kind: 'addComponent', id: 's2', nodePath: 'Part_2', componentType: 'AssetSocket' },
      ],
    } as unknown as RvAssetOp;
    expect(() => assertSocketLeafOp(bad, resolve, root)).toThrow(/_Shape/);
  });
});
