// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { Mesh, MeshStandardMaterial } from 'three';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { transparencyLampFixture } from './helpers/transparency-lamp-fixture';
import { materials, signalRef } from './helpers/transparency-fixture';

afterEach(resetProblemsForTests);

describe('Transparency skips Lamp materials', () => {
  it.each([false, true])('keeps illumination live and reports once (late Lamp: %s)', async (late) => {
    const { h, mesh, authored, optical, lamp } = await transparencyLampFixture(late);
    const live = mesh.material as MeshStandardMaterial;
    expect(mesh.userData._rvLampMesh).toBe(true);
    expect(live).toMatchObject({ transparent: false, depthWrite: true, opacity: 1 });
    expect(materials(h.panel)[0].transparent).toBe(true);
    if (late) expect(optical).not.toBe(authored);
    expect(live.emissiveIntensity).toBeGreaterThan(0);
    lamp.setDisplayedLit(false); expect(live.emissiveIntensity).toBe(0);
    lamp.setDisplayedLit(true); expect(live.emissiveIntensity).toBeGreaterThan(0);
    const report = getProblems().filter((p) => p.code === 'transparency-lamp-skipped');
    expect(report).toHaveLength(1);
    expect(report[0].title).toBe('Transparency on Housing: 1 part(s) with a Lamp stay opaque');
    for (let tick = 0; tick < 10; tick++) h.manager.update();
    expect(getProblems().filter((p) => p.code === 'transparency-lamp-skipped')).toEqual(report);
    const clone = lamp.node.clone(true);
    lamp.restoreAuthoredMaterialOn(clone);
    expect((clone.getObjectByName('LampPanel') as Mesh).material).toBe(authored);
    h.set(false); expect(mesh.material).toBe(live);
    h.component.dispose();
    expect(getProblems().some((p) => p.code === 'transparency-lamp-skipped')).toBe(false);
    lamp.dispose(); expect(mesh.material).toBe(authored); h.dispose();
  });

  it.each(['false', 'unbound', 'disabled'] as const)('retires the skip while %s and reports again on reactivation', async (state) => {
    const { h, lamp } = await transparencyLampFixture(true);
    if (state === 'false') h.set(false);
    else if (state === 'unbound') {
      h.component.SignalTransparent = null; h.component.reapplyConfig();
    } else h.component.enforce(false);
    expect(h.manager.size).toBe(0);
    expect(getProblems().some((p) => p.code === 'transparency-lamp-skipped')).toBe(false);
    if (state === 'false') h.set(true);
    else if (state === 'unbound') {
      Object.assign(h.component, { SignalTransparent: signalRef() }); h.component.reapplyConfig();
    } else h.component.enforce(true);
    expect(getProblems().filter((p) => p.code === 'transparency-lamp-skipped')).toHaveLength(1);
    lamp.dispose(); h.dispose();
  });

  it.each([false, true])('retires the component problem on model clear before the next load (active: %s)', async (active) => {
    const { h, lamp, events } = await transparencyLampFixture(true);
    if (!active) h.set(false);
    expect(h.manager.size).toBe(active ? 1 : 0);
    expect(getProblems().some((p) => p.code === 'transparency-lamp-skipped')).toBe(active);
    events.emit('model-cleared');
    expect(getProblems().some((p) => p.code === 'transparency-lamp-skipped')).toBe(false);
    lamp.dispose(); h.dispose();
  });

  it('takes a mesh over after its Lamp is disposed', async () => {
    const { h, mesh, authored, lamp } = await transparencyLampFixture(false);
    lamp.dispose(); h.manager.update();
    expect(materials(mesh)[0]).toMatchObject({ transparent: true, opacity: 0.35 });
    expect(getProblems().some((p) => p.code === 'transparency-lamp-skipped')).toBe(false);
    h.set(false); expect(mesh.material).toBe(authored); h.dispose();
  });
});
