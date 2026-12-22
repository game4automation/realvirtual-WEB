// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackSide, BoxGeometry, Mesh, MeshStandardMaterial } from 'three';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { getCapabilities } from '../src/core/engine/rv-component-registry';
import { materials, transparencyFixture } from './helpers/transparency-fixture';
import { group, withComponent } from './fixtures/bake-fixture';

afterEach(resetProblemsForTests);

describe('Transparency', () => {
  it.each(['alphaToCoverage', 'alphaHash'] as const)('replaces authored %s with blending, scales the cutout threshold and restores every authored optical value exactly', async (flag) => {
    const authored = new MeshStandardMaterial({ alphaTest: 0.5, opacity: 0.8, side: BackSide, depthWrite: true, transparent: false, [flag]: true });
    const before = authored.toJSON();
    const h = await transparencyFixture({ material: authored });
    h.panel.renderOrder = 17;
    h.set(true);
    expect(materials(h.panel)[0]).toMatchObject({ alphaTest: 0.5 * 0.35, opacity: 0.8 * 0.35, side: BackSide, depthWrite: false, transparent: true, alphaToCoverage: false, alphaHash: false });
    expect(authored.alphaTest).toBe(0.5);
    expect(authored[flag]).toBe(true);
    expect(authored.toJSON()).toEqual(before);
    expect(h.panel.renderOrder).toBe(17);
    h.set(false);
    expect(h.panel.material).toBe(authored);
    expect(authored).toMatchObject({ alphaTest: 0.5, opacity: 0.8, side: BackSide, depthWrite: true, transparent: false });
    expect(authored[flag]).toBe(true);
    expect(authored.toJSON()).toEqual(before);
    expect(h.panel.renderOrder).toBe(17);
    h.dispose();
  });

  it('uses authored opacity times 0.35 and restores the exact material without changing a neighbour', async () => {
    const h = await transparencyFixture();
    expect(h.neighbour.material).toBe(h.original);
    h.set(true);
    expect(materials(h.panel)[0]).toMatchObject({ opacity: 0.8 * 0.35, transparent: true, depthWrite: false });
    expect(h.neighbour.material).toBe(h.original);
    expect(materials(h.neighbour)[0]).toMatchObject({ opacity: 0.8, transparent: false, depthWrite: true });
    h.set(false);
    expect(h.panel.material).toBe(h.original);
    expect(getCapabilities('Transparency')).toMatchObject({ bake: 'keep', ownsMaterial: true, authorable: true, pick: 'none' });
    h.dispose();
  });

  it('applies every material slot and preserves array identity, group data and textures on restore', async () => {
    const base = [new MeshStandardMaterial({ opacity: 0.6 }), new MeshStandardMaterial({ opacity: 0.9 })];
    const h = await transparencyFixture({ material: base });
    const groups = h.panel.geometry.groups;
    const before = structuredClone(groups);
    h.set(true);
    expect(materials(h.panel).map((m) => m.opacity)).toEqual([0.6 * 0.35, 0.9 * 0.35]);
    expect(h.panel.geometry.groups).toBe(groups);
    expect(groups).toEqual(before);
    expect(materials(h.panel)).toHaveLength(2);
    h.set(false);
    expect(h.panel.material).toBe(h.original);
    h.dispose();
  });

  it.each([[0, 0.05], [-1, 0.05], [2, 1], [NaN, 0.35], [undefined, 0.35]])('clamps Opacity %s to %s', async (value, expected) => {
    const h = await transparencyFixture({ config: value === undefined ? {} : { Opacity: value } });
    expect(h.component.Opacity).toBe(expected);
    h.set(true);
    expect(materials(h.panel)[0].opacity).toBeCloseTo(0.8 * expected!);
    h.dispose();
  });

  it('does not clone for an unbound signal or before scene readiness', async () => {
    const h = await transparencyFixture({ bound: false });
    const clone = vi.spyOn(materials(h.panel)[0], 'clone');
    h.set(true); h.manager.update();
    expect(clone).not.toHaveBeenCalled();
    expect(h.panel.material).toBe(h.original);
    expect(h.manager.size).toBe(0);
    h.dispose();
    const pending = await transparencyFixture({ ready: false });
    pending.set(true);
    expect(pending.panel.material).toBe(pending.original);
    pending.component.onSceneReady(pending.ctx);
    expect(materials(pending.panel)[0].transparent).toBe(true);
    pending.dispose();
  });

  it('removes inherited uber-sharing metadata only on the owned clone', async () => {
    const material = new MeshStandardMaterial(); material.name = '__rvUberMaterial'; material.userData._rvShared = true;
    const h = await transparencyFixture({ material }); h.set(true);
    expect(materials(h.panel)[0].name).not.toBe('__rvUberMaterial');
    expect(materials(h.panel)[0].userData._rvShared).toBeUndefined();
    expect(material.name).toBe('__rvUberMaterial'); expect(material.userData._rvShared).toBe(true); h.dispose();
  });

  it('skips complete MU and Source subtrees and reports chunk descendants', async () => {
    const h = await transparencyFixture({ decorate(owner) {
      for (const type of ['MU', 'Source']) {
        const subtree = withComponent(group(type), type);
        const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial()); mesh.name = `${type}Mesh`;
        subtree.add(mesh); owner.add(subtree);
      }
      const moving = withComponent(group('Moving'), 'Drive');
      const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial()); mesh.name = 'Merged';
      moving.add(mesh); owner.add(moving);
    } });
    const excluded: Array<[Mesh, Mesh['material']]> = [];
    for (const name of ['MU', 'Source', 'Moving']) h.node.getObjectByName(name)!.traverse((n) => {
      if ((n as Mesh).isMesh) excluded.push([n as Mesh, (n as Mesh).material]);
    });
    h.set(true);
    for (const [mesh, material] of excluded) expect(mesh.material).toBe(material);
    expect(materials(h.panel)[0].transparent).toBe(true);
    expect(getProblems().some((p) => p.code === 'TRANSPARENCY_CHUNK_SKIPPED')).toBe(true);
    h.dispose();
    expect(getProblems().some((p) => p.code === 'TRANSPARENCY_CHUNK_SKIPPED')).toBe(false);
  });
});
