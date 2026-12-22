// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Guard of contract-bake-picking rule 15a (Vincent, 2026-12-09): a hit inside a
 * placed asset is promoted to the placement root only in the authoring modes
 * (planner, editor). In HMI, commissioning, DES, any other mode and without a
 * mode the override answers nothing, so the innermost pick owner stays the hit.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { Object3D } from 'three';
import {
  PLACEMENT_ROOT_PICK_MODES,
  createPlacementRootOverride,
  findLayoutObjectAncestor,
} from '../src/core/engine/rv-placement-root-pick';

function placement(): { root: Object3D; drive: Object3D; part: Object3D; outside: Object3D } {
  const scene = new Object3D();
  const root = new Object3D();
  root.userData.realvirtual = { LayoutObject: { Label: 'Conveyor' } };
  const drive = new Object3D();
  drive.userData.realvirtual = { Drive: {} };
  const part = new Object3D();
  const outside = new Object3D();
  scene.add(root, outside);
  root.add(drive);
  drive.add(part);
  return { root, drive, part, outside };
}

describe('placement-root pick promotion is mode-scoped (rule 15a)', () => {
  it('lists exactly the authoring modes', () => {
    expect([...PLACEMENT_ROOT_PICK_MODES].sort()).toEqual(['editor', 'planner']);
  });

  for (const mode of ['planner', 'editor']) {
    it(`${mode}: a hit inside a placement resolves to the placement root`, () => {
      const s = placement();
      const override = createPlacementRootOverride(() => mode);
      expect(override(s.drive)).toBe(s.root);
      expect(override(s.part)).toBe(s.root);
      expect(override(s.root)).toBe(s.root);
      expect(override(s.outside)).toBeNull();
    });
  }

  for (const mode of ['hmi', 'commissioning', 'des', 'viewer', 'some-custom-mode', null, undefined]) {
    it(`${String(mode)}: no promotion, the innermost pick owner stays the hit`, () => {
      const s = placement();
      const override = createPlacementRootOverride(() => mode);
      expect(override(s.drive)).toBeNull();
      expect(override(s.part)).toBeNull();
      expect(override(s.root)).toBeNull();
    });
  }

  it('reads the mode per hit, so a mode switch needs no re-registration', () => {
    const s = placement();
    let mode = 'hmi';
    const override = createPlacementRootOverride(() => mode);
    expect(override(s.drive)).toBeNull();
    mode = 'planner';
    expect(override(s.drive)).toBe(s.root);
    mode = 'commissioning';
    expect(override(s.drive)).toBeNull();
  });

  it('findLayoutObjectAncestor walks self first, then the parents', () => {
    const s = placement();
    expect(findLayoutObjectAncestor(s.part)).toBe(s.root);
    expect(findLayoutObjectAncestor(s.root)).toBe(s.root);
    expect(findLayoutObjectAncestor(s.outside)).toBeNull();
  });

  it('the core plugin installs the mode-scoped override, not an unconditional walk', () => {
    const src = readFileSync(new URL('../src/core/hmi/rv-extras-editor.tsx', import.meta.url), 'utf8');
    expect(src).toContain('createPlacementRootOverride(() => viewer.modes?.activeMode)');
    expect(src).not.toMatch(/if \(rv\?\.LayoutObject\) return current;/);
  });
});
