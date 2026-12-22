// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2404 Phase 6 — CONNECT refuses to switch on a second interface with the same signal names
 * (only ENABLED interfaces collide). The refusal becomes ONE Problems entry
 * `connect-interface-name-conflict` per refused interface, naming both interfaces and the names, and
 * the next accepted write of that interface drops it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetConnectStore,
  fetchInterfaces,
  reloadConnectBridges,
  setServerUrl,
  updateInterface,
  type ConnectInterface,
} from '../src/core/hmi/connect-store';
import {
  connectNameConflictObserver,
  connectNameConflictProblemId,
  parseConnectNameCollisions,
  reconcileConnectNameConflicts,
} from '../src/core/hmi/connect-name-conflict';
import { setConnectInterfaceWriteObserver } from '../src/core/hmi/connect-config-ops';
import { clearProblemsOfCode, getProblem } from '../src/core/hmi/problems-store';
import { installFakeGateway, type FakeGateway } from './_connect-ops-fake-gateway';

const UR: ConnectInterface = { id: 'ursim', type: 'S7', enabled: true, allowWebToPlc: false, signals: [{ name: 'Start', protocolAddress: '%Q0.1', type: 'PLCOutputBool' }] } as ConnectInterface;
const RDK: ConnectInterface = { id: 'robodk', type: 'S7', enabled: false, allowWebToPlc: false, signals: [{ name: 'Start', protocolAddress: '%Q0.1', type: 'PLCOutputBool' }] } as ConnectInterface;

// The exact end-state line of ConfigOps.IntroducedCollisions.
const line = (signal: string, on: string, other: string) => `signal-name-collision: '${signal}' on '${on}' already on interface '${other}'`;

let gw: FakeGateway;

beforeEach(async () => {
  _resetConnectStore();
  // src/plugins/connect-ops-viewer.ts installs it in the viewer; the ops chunk never imports it (embed HMI ratchet).
  setConnectInterfaceWriteObserver(connectNameConflictObserver);
  clearProblemsOfCode('connect-interface-name-conflict');
  setServerUrl('http://gw.test:5100');
  gw = installFakeGateway({ interfaces: [structuredClone(UR), structuredClone(RDK)] }); // fresh per test: writes mutate them
  await fetchInterfaces();
  await reloadConnectBridges();
});
afterEach(() => {
  vi.restoreAllMocks();
  setConnectInterfaceWriteObserver(null);
  _resetConnectStore();
  clearProblemsOfCode('connect-interface-name-conflict');
});

describe('parseConnectNameCollisions', () => {
  it('reads the end-state lines, prefixed or not, and ignores every other error', () => {
    expect(parseConnectNameCollisions([
      line('Start', 'robodk', 'ursim'),
      `ops[0] interface.patch: ${line('Stop', 'robodk', 'ursim')}`,
      'SIGNAL_LIMIT_REACHED: 30 > 20',
    ])).toEqual([
      { signal: 'Start', interfaceId: 'robodk', otherInterfaceId: 'ursim' },
      { signal: 'Stop', interfaceId: 'robodk', otherInterfaceId: 'ursim' },
    ]);
  });
});

describe('switching on a second source with the same names', () => {
  it('a refusal reports one entry naming both interfaces and the names; the error still reaches the caller', async () => {
    gw.failOps.push({ status: 400, body: { code: 'ops-rejected', errors: [line('Start', 'robodk', 'ursim'), line('Stop', 'robodk', 'ursim')], results: [] } });

    await expect(updateInterface('robodk', { enabled: true })).rejects.toThrow(/signal-name-collision/);

    const entry = getProblem(connectNameConflictProblemId('robodk'));
    expect(entry).toMatchObject({ code: 'connect-interface-name-conflict', severity: 'warning' });
    expect(entry!.title).toContain('"robodk"');
    expect(entry!.detail).toContain('"ursim"');
    expect(entry!.detail).toContain('"Start", "Stop"');
  });

  it('a refusal for another reason reports nothing', async () => {
    gw.failOps.push({ status: 400, body: { code: 'ops-rejected', errors: ['SIGNAL_LIMIT_REACHED: 30 > 20'], results: [] } });
    await expect(updateInterface('robodk', { enabled: true })).rejects.toThrow();
    expect(getProblem(connectNameConflictProblemId('robodk'))).toBeUndefined();
  });

  it('the next accepted write of that interface drops the entry', async () => {
    gw.failOps.push({ status: 400, body: { code: 'ops-rejected', errors: [line('Start', 'robodk', 'ursim')], results: [] } });
    await expect(updateInterface('robodk', { enabled: true })).rejects.toThrow();
    expect(getProblem(connectNameConflictProblemId('robodk'))).toBeDefined();

    // The user switches the other source off first, then this one on: both writes are accepted.
    await updateInterface('ursim', { enabled: false });
    expect(getProblem(connectNameConflictProblemId('robodk'))).toBeDefined();
    await updateInterface('robodk', { enabled: true });
    expect(getProblem(connectNameConflictProblemId('robodk'))).toBeUndefined();
  });

  it('the entry goes when its interface is gone from the list or the list comes from another gateway', async () => {
    gw.failOps.push({ status: 400, body: { code: 'ops-rejected', errors: [line('Start', 'robodk', 'ursim')], results: [] } });
    await expect(updateInterface('robodk', { enabled: true })).rejects.toThrow();
    expect(getProblem(connectNameConflictProblemId('robodk'))).toBeDefined();

    // Same gateway, interface still there: the entry stays.
    reconcileConnectNameConflicts('http://gw.test:5100', ['ursim', 'robodk']);
    expect(getProblem(connectNameConflictProblemId('robodk'))).toBeDefined();
    // Another gateway's list: the entry no longer describes this configuration.
    reconcileConnectNameConflicts('http://other:5100', ['ursim', 'robodk']);
    expect(getProblem(connectNameConflictProblemId('robodk'))).toBeUndefined();

    gw.failOps.push({ status: 400, body: { code: 'ops-rejected', errors: [line('Start', 'robodk', 'ursim')], results: [] } });
    await expect(updateInterface('robodk', { enabled: true })).rejects.toThrow();
    // The interface was deleted elsewhere: the reloaded list no longer has it.
    gw.interfaces.splice(gw.interfaces.findIndex(i => i.id === 'robodk'), 1);
    await fetchInterfaces();
    expect(getProblem(connectNameConflictProblemId('robodk'))).toBeUndefined();
  });
});
