// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * A parametric edit rebuilds the placement (`rematerializePlacement`). A viewer
 * selection INSIDE the old placement — the family node picked in the hierarchy,
 * the way the standard inspector edits a ParametricComponent — must be
 * re-resolved to the rebuilt nodes. Before (nighttest 2026-11-08) the selection
 * kept the disposed node: the inspector showed the old values and the slider
 * snapped back to them after a committed drag.
 */
import { describe, expect, it } from 'vitest';
import { Group, Object3D } from 'three';
import { selectedPathsInside } from '../src/plugins/layout-planner/index';
import type { SelectionSnapshot } from '../src/core/engine/rv-selection-manager';
import plannerSource from '../src/plugins/layout-planner/index.ts?raw';

function snap(nodes: Object3D[], paths: string[]): SelectionSnapshot {
  return { nodes, primaryNode: nodes.at(-1) ?? null, selectedPaths: paths, primaryPath: paths.at(-1) ?? null };
}

describe('selectedPathsInside', () => {
  const root = new Group(); root.name = 'LoadingGantry';
  const family = new Object3D(); family.name = 'Gantry'; root.add(family);
  const other = new Group(); other.name = 'ChainConveyor-3m';

  it('returns the selected paths when a selected node lies inside the placement', () => {
    expect(selectedPathsInside(snap([family], ['/LoadingGantry/Gantry']), root)).toEqual(['/LoadingGantry/Gantry']);
  });

  it('includes the placement root itself', () => {
    expect(selectedPathsInside(snap([root], ['/LoadingGantry']), root)).toEqual(['/LoadingGantry']);
  });

  it('keeps every selected path (multi-selection) when one of them is inside', () => {
    expect(selectedPathsInside(snap([other, family], ['/ChainConveyor-3m', '/LoadingGantry/Gantry']), root))
      .toEqual(['/ChainConveyor-3m', '/LoadingGantry/Gantry']);
  });

  it('is null for a selection outside the placement, an empty or path-less selection', () => {
    expect(selectedPathsInside(snap([other], ['/ChainConveyor-3m']), root)).toBeNull();
    expect(selectedPathsInside(snap([], []), root)).toBeNull();
    expect(selectedPathsInside(snap([family], []), root)).toBeNull();
    expect(selectedPathsInside(undefined, root)).toBeNull();
  });
});

describe('rematerializePlacement re-resolves a selection inside the rebuilt placement', () => {
  it('captures the paths BEFORE the removal and re-selects them with selectPaths after the build', () => {
    const src = plannerSource;
    const start = src.indexOf('async rematerializePlacement(');
    const body = src.slice(start, src.indexOf('\n  }\n', start));
    const capture = body.indexOf('selectedPathsInside(');
    const remove = body.indexOf('this._removePlacedFromScene(id)');
    const reselect = body.indexOf('selectionManager.selectPaths(reselectPaths)');
    expect(capture).toBeGreaterThan(0);
    expect(remove).toBeGreaterThan(capture);
    expect(reselect).toBeGreaterThan(body.indexOf('this._buildPlacementFromRecord(nextRec)'));
  });
});
