// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect } from 'vitest';
import { PerspectiveCamera, Vector3, Euler } from 'three';
import { RVSpaceMouseNav, deadZone, defaultSpaceMouseSettings, mapDeviceAxes } from '../src/core/engine/rv-spacemouse-nav';
const sample = { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0 };
function rig(distance = 10) {
  const nav = new RVSpaceMouseNav();
  const camera = new PerspectiveCamera();
  camera.position.z = distance;
  return { nav, camera, target: new Vector3() };
}
describe('six degree navigation', () => {
  it('rescales the dead zone continuously', () => {
    expect(deadZone(0.07, 0.08)).toBe(0);
    expect(deadZone(0.08, 0.08)).toBe(0);
    expect(deadZone(1, 0.08)).toBe(1);
    expect(deadZone(-0.54, 0.08)).toBeCloseTo(-0.5);
  });
  it('integrates exponential smoothing independently of frame rate', () => {
    const poses = [30, 60, 120].map(hz => {
      const r = rig();
      r.nav.feed({ ...sample, tx: 0.7 }, 'spacemouse');
      for (let i = 0; i < hz; i++)
        r.nav.step(1 / hz, r.camera, r.target);
      return r.camera.position.x;
    });
    expect(poses[0]).toBeCloseTo(poses[1], 8);
    expect(poses[1]).toBeCloseTo(poses[2], 8);
  });
  it('treats external identically and keeps independent source smoothing with clamped sum', () => {
    const a = rig(), b = rig();
    a.nav.feed({ ...sample, tx: 1 }, 'spacemouse');
    b.nav.feed({ ...sample, tx: 1 }, 'external');
    a.nav.step(1 / 60, a.camera, a.target);
    b.nav.step(1 / 60, b.camera, b.target);
    expect(a.camera.position.toArray()).toEqual(b.camera.position.toArray());
    a.nav.feed({ ...sample, tx: -1 }, 'external');
    a.nav.step(1 / 60, a.camera, a.target);
    expect(a.nav.axes[0]).toBeCloseTo(0.24);
    a.nav.feed({ ...sample, tx: 1 }, 'external');
    for (let i = 0; i < 60; i++)
      a.nav.step(1 / 60, a.camera, a.target);
    expect(a.nav.axes[0]).toBe(1);
  });
  it('supports dominant axis, inversion and distance scaling', () => {
    const a = rig(), b = rig(20);
    for (const r of [a, b]) {
      r.nav.settings.Smoothing = 0;
      r.nav.settings.DominantAxis = true;
      r.nav.settings.InvertTranslation[0] = true;
      r.nav.feed({ ...sample, tx: 1, ty: 0.5 }, 'external');
      r.nav.step(0.1, r.camera, r.target);
    }
    expect(a.camera.position.x).toBeCloseTo(-1);
    expect(a.camera.position.y).toBe(0);
    expect(b.camera.position.x).toBeCloseTo(-2);
  });
  it('orbits around the pivot, zooms toward it and locks the horizon', () => {
    const r = rig();
    r.nav.settings.Smoothing = 0;
    r.nav.feed({ ...sample, ry: 1, rz: 1 }, 'spacemouse');
    r.nav.step(0.1, r.camera, r.target);
    expect(r.camera.position.length()).toBeCloseTo(10);
    expect(r.target.length()).toBeCloseTo(0, 9);
    expect(new Euler().setFromQuaternion(r.camera.quaternion, 'YXZ').z).toBeCloseTo(0);
    r.nav.feed({ ...sample, tz: -1 }, 'spacemouse');
    r.nav.step(0.1, r.camera, r.target);
    expect(r.camera.position.length()).toBeLessThan(10);
    expect(r.target.length()).toBeCloseTo(0, 9);
    r.nav.reset();
    expect(r.nav.step(0.1, r.camera, r.target)).toBe(false);
    expect(defaultSpaceMouseSettings().EyeHeight).toBe(1700);
  });
  it.each([-1, 1])('flies along the view direction for device ty=%s without changing height', ty => {
    const r = rig();
    r.nav.settings.Mode = 'Fly';
    r.nav.settings.Smoothing = 0;
    r.camera.rotation.y = 0.7;
    const forward = new Vector3(0, 0, -1).applyQuaternion(r.camera.quaternion);
    r.target.copy(r.camera.position).addScaledVector(forward, 10);
    const before = r.camera.position.clone();
    r.nav.feed({ ...sample, ty }, 'spacemouse');
    r.nav.step(0.1, r.camera, r.target);
    const delta = r.camera.position.clone().sub(before);
    expect(delta.dot(forward)).toBeCloseTo(-ty, 9);
    expect(delta.y).toBeCloseTo(0, 9);
    expect(delta.clone().cross(forward).length()).toBeCloseTo(0, 9);
  });
  it.each([-1, 1])('flies vertically for device tz=%s without moving along the view direction', tz => {
    const r = rig();
    r.nav.settings.Mode = 'Fly';
    r.nav.settings.Smoothing = 0;
    r.nav.feed({ ...sample, tz }, 'spacemouse');
    r.nav.step(0.1, r.camera, r.target);
    expect(r.camera.position.x).toBe(0);
    expect(r.camera.position.y).toBeCloseTo(-tz, 9);
    expect(r.camera.position.z).toBe(10);
  });
  it('keeps legacy Orbit UpDown pan and exponential zoom exactly', () => {
    const r = rig();
    expect(r.nav.settings.ZoomDirection).toBe('UpDown');
    r.nav.settings.Smoothing = 0;
    r.nav.settings.Sensitivity = 2;
    // Default dead zone maps +/-0.54 to +/-0.5 on each device axis.
    r.nav.feed({ ...sample, tx: 0.54, ty: -0.54, tz: -0.54 }, 'spacemouse');
    r.nav.step(0.1, r.camera, r.target);
    expect(r.camera.position.x).toBeCloseTo(1, 9);
    expect(r.camera.position.y).toBeCloseTo(-1, 9);
    expect(r.camera.position.z).toBeCloseTo(10 * Math.exp(-0.1), 9);
    expect(r.target.distanceTo(new Vector3(1, -1, 0))).toBeLessThan(1e-9);
  });
  it.each([-1, 1])('zooms Orbit ForwardBack with device ty=%s without vertical pan', ty => {
    const r = rig();
    r.nav.settings.ZoomDirection = 'ForwardBack';
    r.nav.settings.Smoothing = 0;
    r.nav.feed({ ...sample, ty }, 'spacemouse');
    r.nav.step(0.1, r.camera, r.target);
    expect(r.camera.position.z).toBeCloseTo(10 * Math.exp(ty * 0.1), 9);
    expect(r.camera.position.y).toBe(0);
    expect(r.target.length()).toBeCloseTo(0, 9);
  });
  it.each([-1, 1])('pans Orbit ForwardBack with device tz=%s without zoom', tz => {
    const r = rig();
    r.nav.settings.ZoomDirection = 'ForwardBack';
    r.nav.settings.Smoothing = 0;
    r.nav.feed({ ...sample, tx: 1, tz }, 'spacemouse');
    r.nav.step(0.1, r.camera, r.target);
    expect(r.camera.position.x).toBeCloseTo(1, 9);
    expect(r.camera.position.y).toBeCloseTo(-tz, 9);
    expect(r.camera.position.z).toBe(10);
    expect(r.target.distanceTo(new Vector3(1, -tz, 0))).toBeLessThan(1e-9);
  });
  it.each(['Fly', 'Orbit'] as const)('inverts each device translation axis before mapping in %s', mode => {
    for (const [index, axis] of (['tx', 'ty', 'tz'] as const).entries()) {
      const r = rig();
      Object.assign(r.nav.settings, { Mode: mode, ZoomDirection: 'ForwardBack', Smoothing: 0 });
      r.nav.settings.InvertTranslation[index] = true;
      r.nav.feed({ ...sample, [axis]: 1 }, 'spacemouse');
      r.nav.step(0.1, r.camera, r.target);
      expect(r.camera.position.x).toBeCloseTo(index === 0 ? -1 : 0, 9);
      expect(r.camera.position.y).toBeCloseTo(index === 2 ? 1 : 0, 9);
      const z = index !== 1 ? 10 : mode === 'Fly' ? 9 : 10 * Math.exp(-0.1);
      expect(r.camera.position.z).toBeCloseTo(z, 9);
    }
  });
  it('selects the dominant device axis and applies its dead zone before mapping', () => {
    const r = rig();
    Object.assign(r.nav.settings, { Mode: 'Fly', Smoothing: 0, DominantAxis: true });
    r.nav.settings.InvertTranslation[1] = true;
    r.nav.feed({ ...sample, tx: 0.3, ty: 0.54, tz: 0.4 }, 'spacemouse');
    r.nav.step(0.1, r.camera, r.target);
    expect(r.camera.position.x).toBe(0);
    expect(r.camera.position.y).toBe(0);
    expect(r.camera.position.z).toBeCloseTo(9.5, 9);
  });
  it.each(['Fly', 'Orbit'] as const)('preserves external camera semantics for both zoom settings in %s', mode => {
    for (const ZoomDirection of ['UpDown', 'ForwardBack'] as const) {
      const r = rig();
      Object.assign(r.nav.settings, { Mode: mode, ZoomDirection, Smoothing: 0, DeadZone: 0 });
      r.nav.feed({ ...sample, tx: 0.2, ty: 0.4, tz: -0.6 }, 'external');
      r.nav.step(0.1, r.camera, r.target);
      expect(r.camera.position.x).toBeCloseTo(0.2, 9);
      expect(r.camera.position.y).toBeCloseTo(0.4, 9);
      expect(r.camera.position.z).toBeCloseTo(mode === 'Fly' ? 9.4 : 10 * Math.exp(-0.06), 9);
    }
  });
  it.each(['Fly', 'Orbit'] as const)('maps SpaceMouse before summing smoothed external input in %s', mode => {
    const r = rig();
    Object.assign(r.nav.settings, { Mode: mode, ZoomDirection: 'ForwardBack' });
    r.nav.feed({ ...sample, ty: 1 }, 'spacemouse');
    r.nav.feed({ ...sample, ty: 1, tz: -1 }, 'external');
    r.nav.step(0.1, r.camera, r.target);
    const tau = -1 / (60 * Math.log(r.nav.settings.Smoothing));
    const amount = 0.1 - tau * (1 - Math.exp(-0.1 / tau));
    expect(r.nav.axes[1]).toBeCloseTo(1 - Math.exp(-0.1 / tau), 9);
    expect(r.nav.axes[2]).toBe(0);
    expect(r.camera.position.y).toBeCloseTo(10 * amount, 9);
    expect(r.camera.position.z).toBeCloseTo(10, 9);
  });
  it('keeps Walk Mode horizontal after mapping and ignores zoom direction in Fly', () => {
    for (const ZoomDirection of ['UpDown', 'ForwardBack'] as const) {
      const r = rig();
      Object.assign(r.nav.settings, { Mode: 'Fly', ZoomDirection, Smoothing: 0, WalkMode: true });
      r.nav.feed({ ...sample, ty: -1, tz: -1 }, 'spacemouse');
      r.nav.step(0.1, r.camera, r.target);
      expect(r.camera.position.y).toBe(0);
      expect(r.camera.position.z).toBeCloseTo(9, 9);
    }
  });
  it('maps device translations purely while preserving rotation axes', () => {
    const axes = Object.freeze([0.2, 0.4, -0.6, 0.1, -0.3, 0.5]);
    const settings = defaultSpaceMouseSettings();
    expect(mapDeviceAxes(axes, settings, 'Orbit')).toEqual(axes);
    expect(mapDeviceAxes(axes, settings, 'Fly')).toEqual([0.2, 0.6, 0.4, 0.1, -0.3, 0.5]);
    settings.ZoomDirection = 'ForwardBack';
    expect(mapDeviceAxes(axes, settings, 'Orbit')).toEqual([0.2, 0.6, 0.4, 0.1, -0.3, 0.5]);
  });
  it('rolls only in Fly without Lock Horizon; Orbit never rolls', () => {
    const rollAfter = (mode: 'Orbit' | 'Fly', lockHorizon: boolean) => {
      const r = rig();
      r.nav.settings.Smoothing = 0;
      r.nav.settings.Mode = mode;
      r.nav.settings.LockHorizon = lockHorizon;
      r.nav.feed({ ...sample, rz: 1 }, 'spacemouse');
      r.nav.step(0.1, r.camera, r.target);
      return new Euler().setFromQuaternion(r.camera.quaternion, 'YXZ').z;
    };
    expect(rollAfter('Orbit', false)).toBeCloseTo(0, 9);
    expect(rollAfter('Orbit', true)).toBeCloseTo(0, 9);
    expect(rollAfter('Fly', true)).toBeCloseTo(0, 9);
    expect(rollAfter('Fly', false)).toBeCloseTo(0.1, 6);
  });
  it('keeps a pivot beside the view axis and rebuilds the target on the new view axis', () => {
    const r = rig();
    r.nav.settings.Smoothing = 0;
    const pivot = new Vector3(3, 1, 0);
    const radius = r.camera.position.distanceTo(pivot);
    r.nav.feed({ ...sample, ry: 1 }, 'spacemouse');
    r.nav.step(0.1, r.camera, r.target, pivot);
    expect(pivot.toArray()).toEqual([3, 1, 0]);
    expect(r.camera.position.distanceTo(pivot)).toBeCloseTo(radius, 9);
    const forward = new Vector3(0, 0, -1).applyQuaternion(r.camera.quaternion);
    const toTarget = r.target.clone().sub(r.camera.position);
    expect(toTarget.clone().normalize().distanceTo(forward)).toBeLessThan(1e-9);
    expect(toTarget.length()).toBeCloseTo(pivot.clone().sub(r.camera.position).dot(forward), 9);
    r.nav.feed({ ...sample, tx: 1 }, 'spacemouse');
    const before = r.camera.position.clone();
    r.nav.step(0.1, r.camera, r.target, pivot);
    const pan = r.camera.position.clone().sub(before);
    expect(pivot.clone().sub(new Vector3(3, 1, 0)).distanceTo(pan)).toBeLessThan(1e-9);
  });
});
