// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Prototype rest-point placement of parked DES parts, split out of des-runner.ts (plan-2725 P1 replaces it). */
import { Vector3, type Object3D } from 'three';
import type { DESMU } from './rv-des-mu';

interface GlideManager { readonly currentTime: number; readonly muCount: number; getMU(i: number): unknown }
interface GlideTweens { activeWindowForMu(id: number, now: number): { t1: number } | null | undefined }
const _matPos = new Vector3();
const _prevPos = new Vector3();

/**
 * Prototype: put every visible MU that has NO running tween onto the
 * rest point of its booking component (first IN point, else the node). A
 * zero-time hand-over (Storage -> Station) creates no tween, so without this
 * the visual stays where the previous tween ended. Called at a few Hz.
 */
/**
 * Like {@link settleRestingVisuals}, but the part travels at `speed` m/s along
 * a right-angled path ("around the corner", like a side transfer): into a
 * station it first runs across (Z) and then along (X); into a storage or sink
 * (collector) first along (X), then across (Z). Height is set at once.
 */
export function glideRestingVisuals(manager: GlideManager, tweens: GlideTweens, dt: number, speed = 0.8): void {
  const now = manager.currentTime;
  const n = manager.muCount;
  let step = speed * dt;
  for (let i = 0; i < n; i++) {
    const mu = manager.getMU(i) as DESMU | null;
    if (!mu || mu.retired || !mu.visual) continue;
    const comp = mu.currentComponent as unknown as { node?: Object3D; inputPoints?: Object3D[] } | null;
    if (!comp?.node) continue;
    const w = tweens.activeWindowForMu(mu.id, now);
    if (w && now < w.t1) continue;
    const rv = comp.node.userData?.realvirtual as Record<string, unknown> | undefined;
    let anchor: Object3D | null = comp.inputPoints && comp.inputPoints.length > 0 ? comp.inputPoints[0] : null;
    if (!anchor && rv && (rv.Station || rv.Storage || rv.Sink)) anchor = comp.node;
    if (!anchor) continue;
    const vnode = (mu.visual as { node?: Object3D }).node;
    if (!vnode) continue;
    anchor.getWorldPosition(_matPos);
    const cur = vnode.position;
    if (cur.distanceToSquared(_matPos) < 1e-6) continue;
    const zFirst = !!(rv && rv.Station);
    step = speed * dt;
    const nx = cur.x, nz = cur.z;
    let x = nx, z = nz;
    const moveZ = (): void => { const d = _matPos.z - z; z += Math.abs(d) <= step ? d : Math.sign(d) * step; step -= Math.abs(z - nz); };
    const moveX = (): void => { const d = _matPos.x - x; const s = Math.max(0, step); x += Math.abs(d) <= s ? d : Math.sign(d) * s; };
    if (zFirst) {
      // Into a station fed by a side transfer: along to the transfer's centre line
      // first (not from where the conveyor dropped the part), then across, then in.
      const prev = (comp as unknown as { previousComponents?: Array<{ node?: Object3D }> }).previousComponents?.[0];
      const prevRv = prev?.node?.userData?.realvirtual as Record<string, unknown> | undefined;
      if (prev?.node && prevRv?.Storage && Math.abs(_matPos.z - z) > 1e-4) {
        prev.node.getWorldPosition(_prevPos);
        const d = _prevPos.x - x;
        if (Math.abs(d) > 1e-4) { const mx = Math.abs(d) <= step ? d : Math.sign(d) * step; x += mx; step -= Math.abs(mx); }
      }
      if (step > 0) { moveZ(); if (Math.abs(_matPos.z - z) < 1e-4) moveX(); }
    }
    else { const d = _matPos.x - x; x += Math.abs(d) <= step ? d : Math.sign(d) * step; step -= Math.abs(x - nx);
      if (Math.abs(_matPos.x - x) < 1e-4 && step > 0) { const dz = _matPos.z - z; z += Math.abs(dz) <= step ? dz : Math.sign(dz) * step; } }
    _matPos.set(x, _matPos.y, z);
    mu.visual.setPosition(_matPos);
  }
}

export function settleRestingVisuals(manager: GlideManager, tweens: GlideTweens, alpha = 1): void {
  const now = manager.currentTime;
  const n = manager.muCount;
  for (let i = 0; i < n; i++) {
    const mu = manager.getMU(i) as DESMU | null;
    if (!mu || mu.retired || !mu.visual) continue;
    const comp = mu.currentComponent as unknown as { node?: Object3D; inputPoints?: Object3D[] } | null;
    if (!comp?.node) continue;
    const w = tweens.activeWindowForMu(mu.id, now);
    if (w && now < w.t1) continue;   // still travelling
    // Rest point: an authored IN point, else the node itself for stations,
    // storages and sinks (their node sits at the part's rest height). A conveyor
    // holds its part at the exit, which its own tween sets - left alone.
    let anchor: Object3D | null = comp.inputPoints && comp.inputPoints.length > 0 ? comp.inputPoints[0] : null;
    if (!anchor) {
      const rv = comp.node.userData?.realvirtual as Record<string, unknown> | undefined;
      if (rv && (rv.Station || rv.Storage || rv.Sink)) anchor = comp.node;
    }
    if (!anchor) continue;
    anchor.getWorldPosition(_matPos);
    const vnode = (mu.visual as { node?: Object3D }).node;
    if (vnode && alpha < 1) {
      const cur = vnode.position;   // visuals hang at the scene root: local = world
      if (cur.distanceToSquared(_matPos) < 1e-6) continue;
      _matPos.lerpVectors(cur, _matPos, alpha);
    }
    mu.visual.setPosition(_matPos);
  }
}
