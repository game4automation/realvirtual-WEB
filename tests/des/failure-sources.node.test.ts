// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import type { MaterialFlowDefinition } from '../../src/core/material-flow/define-material-flow';
import { Downtime } from '@rv/plugins/des/material-flow/Downtime';
import { DES_SNAPSHOT_SCHEMA_VERSION } from '@rv/plugins/des/rv-des-fingerprint';
import { preflightSnapshot, type PreflightContext } from '@rv/plugins/des/rv-des-preflight';
import { transferFixture } from './phase2-transfer-fixture';

function overlap(repair: number) {
  return transferFixture([
    { type: 'Station', props: { MTBF: 4, MTTR: 5, StochasticFailures: false } },
    { type: Downtime as unknown as MaterialFlowDefinition,
      props: { TargetComponentPath: 'Part0', MTBF: 6, MTTR: repair } },
  ]);
}

describe('independent failure sources', () => {
  it('accepts native state without failureSources but rejects an invalid field in preflight', () => {
    const ctx: PreflightContext = {
      fingerprint: {
        schemaVersion: DES_SNAPSHOT_SCHEMA_VERSION, rngVersion: 2, modelHash: 'test', runConfigHash: 'run',
        components: [{ id: 'yard', type: 'PalletYard' }],
      },
      participants: new Map([['yard', { version: 1, validate: () => [] }]]),
      componentTypeOf: id => id === 'yard' ? 'PalletYard' : undefined,
      getActionSchema: () => undefined,
    };
    const check = (state: unknown) => preflightSnapshot({
      version: DES_SNAPSHOT_SCHEMA_VERSION, fingerprint: ctx.fingerprint, simTime: 0, nextEventId: 0,
      eventQueue: [], muIds: [], parts: [{ key: 'yard', version: 1, state }],
    }, ctx);
    const nativeState = { isFailure: false, stateTimings: {} };
    expect(check(nativeState)).toEqual({ ok: true });
    expect(check({ ...nativeState, failureSources: null })).toEqual({ ok: false, problems: [{
      code: 'des-snapshot-contract', path: 'parts[0].state.failureSources',
      reason: 'failureSources must be an array of non-empty strings',
    }] });
  });

  it.each([2, 6])('freezes once and restarts MTBF at the last repair (Downtime MTTR %i)', repair => {
    const { parts: [station, downtime], advance } = overlap(repair);
    const freeze = vi.fn(station.freezeScheduledWork!);
    const resume = vi.fn(station.resumeScheduledWork!);
    station.freezeScheduledWork = freeze;
    station.resumeScheduledWork = resume;
    advance(6);
    expect(station.toSnapshot().failureSources).toEqual(['downtime:' + downtime.desId, 'station']);
    expect(station.prop).toMatchObject({ failed: true, failureStart: 4 });
    advance(8);
    expect(station.isFailure).toBe(true);
    advance(9);
    expect(station.prop).toMatchObject({ failed: false, mtbfPending: repair === 6 });
    expect(station.isFailure).toBe(repair === 6);
    const last = Math.max(9, 6 + repair);
    advance(last + 3);
    expect(station.isFailure).toBe(false);
    expect(station.prop.mtbfPending).toBe(false);
    expect(freeze).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledTimes(1);
    advance(last + 4);
    expect(station.prop.failed).toBe(true);
  });

  it('pauses the remaining MTBF under a legacy source and ignores duplicate changes', () => {
    const { parts: [s], advance } = transferFixture([
      { type: 'Station', props: { MTBF: 10, MTTR: 2, StochasticFailures: false } },
    ]);
    advance(3);
    s.setFailure(true);
    s.setFailure(true);
    s.setFailureSource('external', true);
    advance(11);
    s.setFailure(false);
    s.setFailure(false);
    expect(s.toSnapshot().failureSources).toEqual(['external']);
    s.setFailureSource('external', false);
    advance(17);
    expect(s.isFailure).toBe(false);
    advance(18);
    expect(s.prop.failed).toBe(true);
  });

  it('restores two sources and the later pending restart, and refuses corrupt sets before mutation', () => {
    const { parts: [s], runner, advance } = overlap(6);
    advance(7);
    const both = JSON.parse(runner.snapshotJson());
    advance(10);
    const pending = JSON.parse(runner.snapshotJson());
    expect(s.prop.mtbfPending).toBe(true);
    advance(13);
    for (const invalid of [null, [], [1], [' '], ['station', 'station'], ['downtime:#1']]) {
      const bad = structuredClone(both);
      bad.parts.find((p: { key: string }) => p.key === s.desId).state.failureSources = invalid;
      expect(() => runner.restoreFull(bad)).toThrow(/failureSources/);
      expect(s.isFailure).toBe(false);
    }
    for (const saved of [both, pending]) {
      runner.restoreFull(saved);
      expect(s.isFailure).toBe(true);
      expect(s.prop.mtbfPending).toBe(saved === pending);
      advance(11);
      expect(s.isFailure).toBe(true);
      advance(12);
      expect(s.isFailure).toBe(false);
      advance(16);
      expect(s.prop.failed).toBe(true);
    }
  });

  it('refuses capture of an active runtime-only Downtime id', () => {
    const { parts: [s] } = transferFixture([{ type: 'Station' }]);
    s.setFailureSource('downtime:#7', true);
    expect(() => s.toSnapshot()).toThrow(/stable DES address/);
  });
});
