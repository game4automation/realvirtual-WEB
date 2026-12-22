// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Material, Mesh, MeshStandardMaterial } from 'three';
import { constructComponentOnNode } from '../src/core/engine/rv-scene-loader';
import type { RVTransparency } from '../src/core/engine/rv-transparency';
import { materials, signalRef, transparencyFixture } from './helpers/transparency-fixture';
import { group, withComponent } from './fixtures/bake-fixture';

async function nested(outerFirst = false) {
  const config = { SignalTransparent: signalRef('Root/Housing/InnerSignal'), Opacity: 0.2 };
  const h = await transparencyFixture({ ready: false, config: { Opacity: 0.6 }, decorate(owner) {
    const inner = withComponent(group('Inner'), 'Transparency', config);
    const mesh = new Mesh(new BoxGeometry(), [new MeshStandardMaterial({ opacity: 0.9 }), new MeshStandardMaterial({ opacity: 0.7 })]);
    mesh.name = 'InnerPanel'; inner.add(mesh);
    owner.add(inner, withComponent(group('InnerSignal'), 'PLCOutputBool'));
  } });
  const mesh = h.template.getObjectByName('InnerPanel')! as Mesh;
  const authored = mesh.material;
  h.store.register('InnerTransparent', 'Root/Housing/InnerSignal', false, 'PLCOutputBool');
  if (outerFirst) { h.component.onSceneReady(h.ctx); h.set(true); }
  const inner = constructComponentOnNode(h.deps, h.template.getObjectByName('Inner')!, 'Transparency', config) as RVTransparency;
  inner.onSceneReady(h.ctx);
  if (!outerFirst) h.component.onSceneReady(h.ctx);
  return { h, mesh, authored, inner, setInner(value: boolean) { h.store.set('InnerTransparent', value); } };
}

describe('nested Transparency ownership', () => {
  it.each([[false, false], [false, true], [true, false], [true, true]])('independent signals outer=%s inner=%s choose the nearest active ancestor', async (outerOn, innerOn) => {
    const { h, mesh, authored, inner, setInner } = await nested();
    h.set(outerOn); setInner(innerOn); h.manager.update();
    expect(materials(h.panel)[0].opacity).toBeCloseTo(0.8 * (outerOn ? 0.6 : 1));
    const factor = innerOn ? 0.2 : outerOn ? 0.6 : 1;
    expect(materials(mesh).map((m) => m.opacity)).toEqual([0.9 * factor, 0.7 * factor]);
    if (!outerOn && !innerOn) expect(mesh.material).toBe(authored);
    inner.dispose(); h.dispose();
    expect(mesh.material).toBe(authored);
  });

  it.each([false, true])('has no steady-state material churn regardless of initialization order (outer first: %s)', async (outerFirst) => {
    const { h, mesh, authored, inner, setInner } = await nested(outerFirst);
    h.set(true); setInner(true); h.manager.update();
    const current = mesh.material;
    const clone = vi.spyOn(Material.prototype, 'clone');
    const dispose = vi.spyOn(Material.prototype, 'dispose');
    h.dirty.mockClear();
    try {
      for (let tick = 0; tick < 50; tick++) expect(h.manager.update()).toBe(false);
      expect(mesh.material).toBe(current);
      expect(clone).not.toHaveBeenCalled(); expect(dispose).not.toHaveBeenCalled();
      expect(h.dirty).not.toHaveBeenCalled();
    } finally { clone.mockRestore(); dispose.mockRestore(); }
    inner.dispose(); h.manager.update();
    expect(materials(mesh).map((m) => m.opacity)).toEqual([0.9 * 0.6, 0.7 * 0.6]);
    h.set(false); expect(mesh.material).toBe(authored); h.dispose();
  });

  it('hands a disabled inner subtree to the outer component on its next evaluation', async () => {
    const { h, mesh, authored, inner, setInner } = await nested();
    h.set(true); setInner(true); h.manager.update();
    setInner(false); h.manager.update();
    expect(materials(mesh)[0].opacity).toBeCloseTo(0.9 * 0.6);
    h.set(false); expect(mesh.material).toBe(authored);
    setInner(true); h.manager.update();
    expect(materials(mesh)[0].opacity).toBeCloseTo(0.9 * 0.2);
    setInner(false); expect(mesh.material).toBe(authored);
    inner.dispose(); h.dispose();
  });
});
