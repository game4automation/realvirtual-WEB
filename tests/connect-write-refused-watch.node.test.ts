// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { clearConnectWriteDrops, connectWriteDrops, reportConnectWriteDrop } from '../src/core/hmi/connect-state';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { connectTabMayWrite, countModelPlcInputs, evaluateWriteRefused, type WriteRefusedInput } from '../src/core/hmi/connect-write-refused-watch';

function input(patch: Partial<WriteRefusedInput> = {}): WriteRefusedInput {
  return { now: 10000, modelInputs: 2, refusal: { count: 0, at: 9000 },
    seat: { supported: false, mine: false, holder: null, since: null, failClosed: false },
    lease: { heldElsewhere: false, holder: null, since: null }, ...patch };
}
describe('write refused visibility', () => {
  it('has no notice without a refusal', () => expect(evaluateWriteRefused(input()).show).toBe(false));
  afterEach(() => clearConnectWriteDrops());
  it.each([
    [1, 9000, 2, true, 14000], [1, 9000, 0, false, null],
    [1, 4000, 2, false, null], [1, 5000, 2, false, null],
  ] as const)('evaluates explicit refusals (%s %s %s)', (count, at, modelInputs, show, hideAt) => {
    expect(evaluateWriteRefused(input({ refusal: { count, at }, modelInputs }))).toMatchObject({ show, hideAt, status: false });
  });
  it('plan-2400 E2: 100 cyclic transport drops never trigger a banner', () => {
    reportConnectWriteDrop(100, 'gate');
    expect(connectWriteDrops.getSnapshot().count).toBe(100);
    expect(evaluateWriteRefused(input())).toMatchObject({ show: false, status: false });
  });
  it('plan-951: a foreign seat without a refusal shows nothing, even when the model has inputs', () => {
    const seat = { ...input().seat, supported: true, holder: 'browser abc', since: '2026-11-13T09:14:00Z' };
    expect(evaluateWriteRefused(input({ seat }))).toMatchObject({ show: false, status: false, holder: seat.holder, canTakeOver: true, hideAt: null });
  });
  it('plan-951: after a refusal the quiet status follows the banner while the seat is elsewhere', () => {
    const seat = { ...input().seat, supported: true, holder: 'browser abc', since: '2026-11-13T09:14:00Z' };
    const refusal = { count: 1, at: 1000 };
    expect(evaluateWriteRefused(input({ seat, refusal }))).toMatchObject({ show: false, status: true, holder: seat.holder, since: seat.since, canTakeOver: true, hideAt: null });
    expect(evaluateWriteRefused(input({ seat, refusal, modelInputs: 0 }))).toMatchObject({ show: false, status: false });
  });
  it('plan-951: shows quiet status for a foreign lease on legacy and multiple-seat gateways only after a refusal', () => {
    const lease = { heldElsewhere: true, holder: 'browser def', since: '2026-11-13T09:14:00Z' };
    const refusal = { count: 1, at: 1000 };
    expect(evaluateWriteRefused(input({ lease }))).toMatchObject({ show: false, status: false });
    expect(evaluateWriteRefused(input({ lease, refusal }))).toMatchObject({ show: false, status: true, holder: lease.holder, canTakeOver: false });
    expect(evaluateWriteRefused(input({ lease, refusal, seat: { ...input().seat, supported: true, mine: true } }))).toMatchObject({ show: false, status: true, canTakeOver: false });
  });
  it('does not infer refusal from ownership or fail-closed alone', () => {
    expect(evaluateWriteRefused(input({ seat: { ...input().seat, supported: true, mine: true } }))).toMatchObject({ show: false, status: false });
    expect(evaluateWriteRefused(input({ seat: { ...input().seat, failClosed: true } }))).toMatchObject({ show: false, status: false });
  });
  it.each(['refusal', 'seat', 'lease'] as const)('suppresses %s refusals when fail-closed', reason => {
    const base = input();
    const seat = { ...base.seat, failClosed: true,
      supported: reason === 'seat', holder: reason === 'seat' ? 'browser abc' : null };
    expect(evaluateWriteRefused(input({
      seat,
      refusal: { ...base.refusal, count: reason === 'refusal' ? 1 : 0 },
      lease: { ...base.lease, heldElsewhere: reason === 'lease' },
    }))).toMatchObject({ show: false, status: false });
  });
  it('expires an explicit refusal even while another tab still holds the seat', () => {
    const base = input({ refusal: { count: 1, at: 9000 }, seat: { ...input().seat, supported: true, holder: 'other' } });
    expect(evaluateWriteRefused(base)).toMatchObject({ show: true, status: false, hideAt: 14000 });
    expect(evaluateWriteRefused({ ...base, now: 14000 })).toMatchObject({ show: false, status: true, hideAt: null });
    expect(evaluateWriteRefused({ ...base, modelInputs: 0 })).toMatchObject({ show: false, status: false, hideAt: null });
    expect(evaluateWriteRefused({ ...base, refusal: { count: 2, at: 9500 } }).key).toBe(evaluateWriteRefused(base).key);
  });
  it('prefers the seat holder and changes dismissal identity with its holder', () => {
    const first = input({ seat: { ...input().seat, supported: true, holder: 'seat' }, lease: { heldElsewhere: true, holder: 'lease', since: null } });
    const a = evaluateWriteRefused(first);
    expect(a.holder).toBe('seat');
    expect(evaluateWriteRefused({ ...first, seat: { ...first.seat, holder: 'next' } }).key).not.toBe(a.key);
  });
  it.each([true, false])('requires both seat and lease permission (lease %s)', leaseOk => {
    for (const mine of [true, false]) {
      expect(connectTabMayWrite({ supported: true, mine, failClosed: false }, leaseOk)).toBe(mine && leaseOk);
      expect(connectTabMayWrite({ supported: true, mine, failClosed: true }, leaseOk)).toBe(false);
    }
    expect(connectTabMayWrite({ supported: false, mine: false, failClosed: false }, leaseOk)).toBe(leaseOk);
  });
  it('counts model PLC inputs independently of discovery, excluding interface-only signals', () => {
    const store = new SignalStore();
    store.register('Input', 'Machine/Input', false, 'PLCInputBool');
    store.register('External', '__iface__/external', false, 'PLCInputBool');
    store.register('Output', 'Machine/Output', false, 'PLCOutputBool');
    expect(countModelPlcInputs(store)).toBe(1);
    expect(countModelPlcInputs(null)).toBe(0);
  });
});
