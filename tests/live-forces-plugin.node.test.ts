// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2281 F6 / plugins rules 4, 9 — the live-force plugin against a FAKE bridge (the public
 * side never sees the mechanism; tier-boundary 5):
 *  - cheap when off: no live mechanism → no snapshot is ever asked for, the icon list is empty,
 *  - the ring buffer keeps EXACTLY the last ForceWindow × ForceSampleRate samples,
 *  - a repeated sample (same sampleSeq) is stored once, an invalid one as a gap (NaN),
 *  - current / peak / RMS over the window,
 *  - model clear and deactivation release every buffer and empty the icon list,
 *  - the plugin writes no signal: it has no signal handle at all.
 */

import { describe, expect, it } from 'vitest';
import {
  LIVE_LIST_POLL_S,
  LiveForceRecorder,
  MechanismLiveForcesPlugin,
  windowMetrics,
} from '../src/plugins/mechanism-live-forces-plugin';
import type { MechanismUiBridge } from '../src/core/engine/rv-kinematic-registry';
import type { MechanismLiveForcesSnapshot } from '../src/core/engine/rv-live-forces-types';

const PATH = 'Machine/Delta';

function snap(seq: number, value: number, over: Partial<MechanismLiveForcesSnapshot> = {}): MechanismLiveForcesSnapshot {
  return {
    mechanismPath: PATH, name: 'Delta', mode: 'mapped', windowS: 5, sampleRateHz: 20,
    sampleSeq: seq, timeS: seq / 20, status: 'ok', statusText: 'ok', massesEstimated: false,
    conditionNumber: 2, invalidSamples: 0, lastSampleCostMs: 0.2, findings: [],
    joints: [{
      jointPath: `${PATH}/J_Rail1`, componentType: 'KinematicJoint', name: 'J_Rail1', unit: 'N',
      value, valid: true, motorTorque: value / 100, motorValid: true, ratedTorque: 0.5, peakTorque: 1.9,
      motorVerified: false, dataSource: '',
    }],
    ...over,
  };
}

class FakeBridge {
  live = false;
  seq = 0;
  value = 0;
  snapshotCalls = 0;
  listCalls = 0;
  listLiveForceMechanisms(): string[] { this.listCalls++; return this.live ? [PATH] : []; }
  liveForcesSnapshot(path: string): MechanismLiveForcesSnapshot | null {
    this.snapshotCalls++;
    return this.live && path === PATH ? snap(this.seq, this.value) : null;
  }
}

function plugin(bridge: FakeBridge): MechanismLiveForcesPlugin {
  return new MechanismLiveForcesPlugin({ getBridge: () => bridge as unknown as MechanismUiBridge });
}

describe('plan-2281 — the live-force recorder', () => {
  it('keeps exactly the last window × rate samples', () => {
    const rec = new LiveForceRecorder();
    for (let i = 1; i <= 250; i++) rec.push(snap(i, i));
    expect(rec.capacityOf(PATH)).toBe(100); // 5 s × 20 Hz
    const v = rec.views()[0];
    expect(v.time).toHaveLength(100);
    expect(v.series[0].force).toHaveLength(100);
    expect(v.series[0].force[0]).toBe(151);
    expect(v.series[0].force[99]).toBe(250);
    expect(v.time[99] - v.time[0]).toBeCloseTo(99 / 20, 9);
  });

  it('stores a repeated sampleSeq once and an invalid sample as a gap', () => {
    const rec = new LiveForceRecorder();
    expect(rec.push(snap(1, 10))).toBe(true);
    expect(rec.push(snap(1, 10))).toBe(false);
    const bad = snap(2, 99);
    bad.joints[0].valid = false;
    bad.joints[0].motorValid = false;
    expect(rec.push(bad)).toBe(true);
    const s = rec.views()[0].series[0];
    expect(s.force[0]).toBe(10);
    expect(Number.isNaN(s.force[1])).toBe(true);
    expect(Number.isNaN(s.motor![1])).toBe(true);
  });

  it('re-sizes on a changed window / rate', () => {
    const rec = new LiveForceRecorder();
    rec.push(snap(1, 1));
    rec.push(snap(2, 1, { windowS: 10 }));
    expect(rec.capacityOf(PATH)).toBe(200);
    expect(rec.timesOf(PATH)).toHaveLength(1);
  });

  it('current / peak / RMS skip invalid samples', () => {
    const m = windowMetrics([3, -4, Number.NaN, 0]);
    expect(m.current).toBe(0);
    expect(m.peak).toBe(4);
    expect(m.rms).toBeCloseTo(Math.sqrt((9 + 16 + 0) / 3), 12);
    expect(windowMetrics([Number.NaN])).toEqual({ current: null, peak: null, rms: null });
  });
});

describe('plan-2281 — the plugin', () => {
  it('asks for nothing but the live list while no mechanism is live (cheap when off)', () => {
    const b = new FakeBridge();
    const p = plugin(b);
    for (let i = 0; i < 600; i++) p.onFixedUpdatePost(1 / 60); // 10 s
    expect(b.snapshotCalls).toBe(0);
    expect(b.listCalls).toBeLessThanOrEqual(Math.ceil(10 / LIVE_LIST_POLL_S) + 1);
    expect(p.livePaths).toEqual([]);
    expect(p.views()).toEqual([]);
  });

  it('shows the mechanism once it is live and samples at its rate', () => {
    const b = new FakeBridge();
    const p = plugin(b);
    let notified = 0;
    p.subscribe(() => { notified++; });
    b.live = true;
    for (let k = 1; k <= 120; k++) { // 2 s at 60 Hz, the mechanism samples every 3rd tick
      if (k % 3 === 0) { b.seq++; b.value = k; }
      p.onFixedUpdatePost(1 / 60);
    }
    expect(p.livePaths).toEqual([PATH]);
    expect(notified).toBe(1); // the list changed once — samples do not notify
    const v = p.views()[0];
    expect(v.series[0].force.length).toBe(b.seq); // no sample lost, none doubled
  });

  it('model clear and deactivation release everything and hide the icon', () => {
    const b = new FakeBridge();
    const p = plugin(b);
    b.live = true;
    for (let k = 1; k <= 60; k++) { b.seq++; p.onFixedUpdatePost(1 / 60); }
    expect(p.recorder.size).toBe(1);
    let notified = 0;
    p.subscribe(() => { notified++; });
    p.onModelCleared();
    expect(p.recorder.size).toBe(0);
    expect(p.livePaths).toEqual([]);
    expect(notified).toBe(1);
    for (let k = 1; k <= 60; k++) { b.seq++; p.onFixedUpdatePost(1 / 60); }
    expect(p.recorder.size).toBe(1);
    p.onDeactivate();
    expect(p.recorder.size).toBe(0);
    expect(p.livePaths).toEqual([]);
    p.dispose();
  });

  it('drops a mechanism that stops being live', () => {
    const b = new FakeBridge();
    const p = plugin(b);
    b.live = true;
    for (let k = 1; k <= 60; k++) { b.seq++; p.onFixedUpdatePost(1 / 60); }
    b.live = false;
    for (let k = 1; k <= 60; k++) p.onFixedUpdatePost(1 / 60);
    expect(p.livePaths).toEqual([]);
    expect(p.recorder.size).toBe(0);
  });

  it('has no signal access: it is a reader of the bridge only (signals rule 6)', () => {
    const p = plugin(new FakeBridge()) as unknown as Record<string, unknown>;
    expect(Object.keys(p).some((k) => /signal|writer/i.test(k))).toBe(false);
  });
});

describe('plan-2282 — no UI of its own, optional joint fields', () => {
  it('carries no slots: the window and its button are Private (tier-boundary 5)', () => {
    const p = plugin(new FakeBridge()) as unknown as { slots?: unknown };
    expect(p.slots).toBeUndefined();
  });

  it('passes the optional link path through to the series views', () => {
    const rec = new LiveForceRecorder();
    const s = snap(1, 10);
    s.joints[0].linkPath = `${PATH}/Rail1`;
    s.joints[0].originWorld = [0, 1, 0];
    s.joints[0].axisWorld = [0, 0, 1];
    rec.push(s);
    const view = rec.views()[0];
    expect(view.series[0].linkPath).toBe(`${PATH}/Rail1`);
    expect(view.series[0].jointPath).toBe(`${PATH}/J_Rail1`);
    expect(view.snapshot.joints[0].axisWorld).toEqual([0, 0, 1]);
  });

  it('an older bridge without the optional fields gives a null link path', () => {
    const rec = new LiveForceRecorder();
    rec.push(snap(1, 10));
    expect(rec.views()[0].series[0].linkPath).toBeNull();
  });
});
