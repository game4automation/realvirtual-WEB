// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { Material, MeshStandardMaterial } from 'three';
import { CoreSubsystems, type CoreSubsystemsHost } from '../src/core/engine/rv-core-subsystems';
import { materials, transparencyFixture } from './helpers/transparency-fixture';

describe('Transparency frame manager', () => {
  it('performs no clones, disposals or render requests in stable TRUE frames, including pause', async () => {
    const h = await transparencyFixture(); h.set(true); h.manager.update(); h.dirty.mockClear();
    const clone = vi.spyOn(Material.prototype, 'clone');
    const dispose = vi.spyOn(Material.prototype, 'dispose');
    const render = vi.fn();
    const core = new CoreSubsystems({
      transportManager: null, tankFillManager: null, pipeFlowManager: null, lampManager: null,
      energyChainManager: null, gizmoManager: { tick: () => false },
      transparencyManager: h.manager, markRenderDirty: render, markShadowsDirty() {},
    } as unknown as CoreSubsystemsHost);
    for (let i = 0; i < 100; i++) core.visuals(0);
    expect(clone).not.toHaveBeenCalled(); expect(dispose).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled(); expect(h.dirty).not.toHaveBeenCalled();
    clone.mockRestore(); dispose.mockRestore(); h.dispose();
  });

  it('repeated foreign replacements keep one active clone and never use an own clone as base', async () => {
    const h = await transparencyFixture(); h.set(true); h.manager.update();
    const previous = materials(h.panel)[0];
    const oldDispose = vi.spyOn(previous, 'dispose');
    let last = new MeshStandardMaterial();
    for (let i = 0; i < 12; i++) {
      const old = materials(h.panel)[0]; const dispose = vi.spyOn(old, 'dispose');
      last = new MeshStandardMaterial({ opacity: 0.5 + i * 0.01 }); h.panel.material = last;
      expect(h.manager.update()).toBe(true);
      expect(materials(h.panel)[0].opacity).toBeCloseTo(last.opacity * 0.35);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(h.manager.update()).toBe(false);
    }
    expect(oldDispose).toHaveBeenCalledTimes(1);
    h.set(false); expect(h.panel.material).toBe(last); expect(h.manager.size).toBe(0);
    // A late owner may return a disposed own identity; FALSE still unwraps it.
    h.panel.material = previous; h.component.enforce(false);
    expect(h.panel.material).toBe(h.original);
    h.dispose();
  });

  it('leaves foreign materials standing on FALSE and clears active instances on model clear', async () => {
    const h = await transparencyFixture(); h.set(true);
    const dispose = vi.spyOn(materials(h.panel)[0], 'dispose');
    const foreign = new MeshStandardMaterial(); h.panel.material = foreign;
    h.set(false);
    expect(h.panel.material).toBe(foreign); expect(dispose).toHaveBeenCalledTimes(1);
    expect(h.manager.size).toBe(0);
    h.set(true); expect(h.manager.size).toBe(1);
    h.manager.clear();
    expect(h.manager.size).toBe(0); expect(h.panel.material).toBe(foreign);
    expect(h.reapply.size).toBe(0); expect(h.manager.update()).toBe(false);
    h.dispose();
  });

  it('adapts to a foreign array length without changing geometry groups', async () => {
    const h = await transparencyFixture(); h.set(true);
    const groups = h.panel.geometry.groups;
    const bases = [new MeshStandardMaterial(), new MeshStandardMaterial({ opacity: 0.5 })];
    h.panel.material = bases;
    h.manager.update();
    expect(materials(h.panel).map((m) => m.opacity)).toEqual([0.35, 0.5 * 0.35]);
    expect(h.panel.geometry.groups).toBe(groups);
    h.set(false); expect(h.panel.material).toBe(bases); h.dispose();
  });

  it('replaces a retired own clone returned by a late owner without compounding opacity', async () => {
    const h = await transparencyFixture(); h.set(true);
    const retired = materials(h.panel)[0]; h.set(false); h.set(true);
    h.panel.material = retired; h.manager.update();
    expect(h.panel.material).not.toBe(retired);
    expect(materials(h.panel)[0].opacity).toBeCloseTo(0.8 * 0.35);
    h.set(false); expect(h.panel.material).toBe(h.original); h.dispose();
  });

  it('does not replace a foreign array container on FALSE even when its slots match the original', async () => {
    const h = await transparencyFixture({ material: [new MeshStandardMaterial(), new MeshStandardMaterial()] });
    const foreign = (h.original as Material[]).slice();
    h.set(true); h.panel.material = foreign; h.set(false);
    expect(h.panel.material).toBe(foreign); h.dispose();
  });
});
