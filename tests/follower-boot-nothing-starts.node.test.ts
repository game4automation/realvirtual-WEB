// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetFollowerBootForTests, followerSkippedSubsystems, followerWriteGate,
  MULTIUSER_WRITER_ID } from '../src/core/engine/rv-follower-flag';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { getConnectLease } from '../src/core/hmi/connect-document-lease';
import { getConnectWriteSeat } from '../src/core/hmi/connect-write-seat';
import { followerBootProbes, scanFollowerBootSubsystems } from './helpers/follower-boot-probes';

let fixture: ReturnType<typeof followerBootProbes> | undefined;
beforeEach(() => {
  _resetFollowerBootForTests(true);
  vi.stubGlobal('window', { location: new URL('http://localhost/?muRole=follower'), addEventListener() {}, removeEventListener() {} });
});
afterEach(() => {
  try { fixture?.dispose(); }
  finally {
    fixture = undefined; resetSlotAuthority(); vi.restoreAllMocks(); vi.unstubAllGlobals();
    _resetFollowerBootForTests(null);
  }
});

describe('a follower document never starts local simulation subsystems', () => {
  for (const follower of [true, false]) it(`${follower ? 'FOLLOWER' : 'CONTROL'}: real start sites and 120 ticks`, async () => {
    _resetFollowerBootForTests(follower);
    fixture = followerBootProbes();
    const { FOLLOWER_BOOT_SUBSYSTEMS, store } = fixture;
    for (const probe of Object.values(FOLLOWER_BOOT_SUBSYSTEMS)) await probe.start();
    for (let tick = 0; tick < 120; tick++) fixture.tick();
    for (const [id, probe] of Object.entries(FOLLOWER_BOOT_SUBSYSTEMS)) {
      expect(probe.observe(), `${id}: ${probe.site}`).toBe(!follower);
    }
    expect(followerSkippedSubsystems()).toEqual(follower ? Object.keys(FOLLOWER_BOOT_SUBSYSTEMS).sort() : []);
    expect(store.rejectedWriterIds()).toEqual([]);
    if (follower) {
      expect(store.isWriteAllowed({ writerId: 'local', writerKind: 'component' })).toBe(false);
      expect(store.isWriteAllowed({ writerId: MULTIUSER_WRITER_ID, writerKind: 'remote' })).toBe(true);
      expect(fixture.tm.mus).toHaveLength(0);
      expect(fixture.behaviors.activeCount).toBe(0); expect(fixture.behaviorCalls).toBe(0);
      expect(fixture.createScriptHost).not.toHaveBeenCalled(); expect(fixture.scripts.instances).toHaveLength(0);
      expect(fixture.scriptSubscriptionCount()).toBe(0);
      for (const name of ['ScriptStarted', 'ScriptCallbacks', 'ScriptTicks']) expect(store.get(name), name).toBe(0);
      expect(fixture.listeners.size).toBe(0);
      expect(getConnectLease()).toEqual(fixture.leaseBefore);
      expect(getConnectWriteSeat()).toEqual(fixture.seatBefore);
      expect(fixture.leaseRequest).not.toHaveBeenCalled(); expect(fixture.seatRequest).not.toHaveBeenCalled();
      for (const request of Object.values(fixture.fmuApi)) expect(request).not.toHaveBeenCalled();
    } else {
      // Prove the identified writers in the SAME fixture actually run in the control.
      for (const name of ['Logic', 'Behavior', 'Interface', 'Stream', 'DES']) expect(store.get(name), name).toBe(1);
      expect(store.get('Flow.Run')).toBe(true); expect(fixture.behaviorCalls).toBe(120);
      expect(store.get('ScriptStarted')).toBe(1); expect(store.get('ScriptCallbacks')).toBe(1);
      expect(store.get('ScriptTicks')).toBe(120); expect(fixture.createScriptHost).toHaveBeenCalledOnce();
      expect(fixture.scriptSubscriptionCount()).toBe(1);
      expect(fixture.leaseRequest).toHaveBeenCalledOnce();
    }
  }, 15_000);

  it('detects a refused local writer, while the replication writer applies its value', () => {
    fixture = followerBootProbes();
    const { store } = fixture;
    store.setWriteGate(followerWriteGate);
    store.createWriter('component:detector-self-test', 'component').set('Logic', 99);
    expect(store.get('Logic')).toBe(0);
    expect(store.rejectedWriterIds()).toEqual(['component:detector-self-test']);
    store.createWriter(MULTIUSER_WRITER_ID, 'remote').set('Logic', 42);
    expect(store.get('Logic')).toBe(42);
    expect(store.rejectedWriterIds()).toEqual(['component:detector-self-test']);
  });

  it('covers every literal boot subsystem in Core and the optional Private sibling', () => {
    fixture = followerBootProbes();
    const { ids, hasPrivate } = scanFollowerBootSubsystems();
    // The bridge has conditional channel/tool gates, not a subsystem-wide boot skip (commands-mcp 8).
    expect(ids).not.toContain('mcp-bridge');
    expect(Object.keys(fixture.FOLLOWER_BOOT_SUBSYSTEMS)).not.toContain('mcp-bridge');
    // plan-789 ports the Core gates only; the Private sites (ai-prompt-health, plc-runner) are not gated yet.
    void hasPrivate;
    expect(ids.filter(id => id !== 'ai-prompt-health' && id !== 'plc-runner'))
      .toEqual(Object.keys(fixture.FOLLOWER_BOOT_SUBSYSTEMS).sort());
  });
});
