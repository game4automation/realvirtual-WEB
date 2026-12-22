// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect, vi } from 'vitest';
import { buildPlcIndex } from '../src/core/hmi/connect-plc-index';
import { ConnectPlugin } from '../src/plugins/connect-plugin';
import { makeSyncFixture, node, plc } from './helpers/signal-sync-fixture';
import { applyConnectPerformanceFromHealth, resetConnectPerformance } from '../src/core/hmi/connect-performance';
import { configureDocumentLease, resetConnectDocumentLease, setConnectWebDocument } from '../src/core/hmi/connect-document-lease';

describe('ConnectPlugin', () => {
  it.each(['flat', 'topic'])('keeps model and PLC comments separate on every %s CONNECT transition', container => {
    const name = 'Cell.Run';
    const { store } = makeSyncFixture(parent =>
      node('Run', parent, plc('PLCOutputBool', name, { Comment: 'Model' })));
    store.setSignalMeta(name, { unit: 'source unit' });
    const mirror = (comment?: string) => {
      const signals = [{ name, comment, type: 'PLCOutputBool', record: false, protocolAddress: 'Q0.1' }];
      store.setPlcIndex(buildPlcIndex([container === 'flat'
        ? { id: 'a', type: 'S7', enabled: true, signals }
        : { id: 'b', type: 'MQTT', enabled: true, signals: [], topics: [{ topic: 'line', mode: 'Single', signals }] }]));
      expect(store.plcMeta(name)?.comment).toBe(comment);
      expect(store.getSignalMeta(name)).toMatchObject({
        address: 'Q0.1', unit: 'source unit', source: container === 'flat' ? 'S7' : 'MQTT · line',
      });
      return store.getSignalMeta(name);
    };
    expect(mirror('')?.comment).toBe('Model');
    expect(mirror('PLC')?.comment).toBe('Model');
    store.setSignalMeta(name, { comment: 'Updated' });
    expect(mirror('')?.comment).toBe('Updated');
    expect(mirror('PLC again')?.comment).toBe('Updated');
    store.clearSignalMetaField(name, 'comment');
    expect(mirror('')).not.toHaveProperty('comment');
    expect(mirror('PLC again')?.comment).toBe('PLC again');
    expect(mirror()).not.toHaveProperty('comment');
  });

  it('should have correct id', () => {
    const plugin = new ConnectPlugin();
    expect(plugin.id).toBe('connect');
  });

  it('should register an activity-bar slot', () => {
    const plugin = new ConnectPlugin();
    expect(plugin.slots).toBeDefined();
    // CONNECT opens a left-docked window, so its button lives in the left
    // ACTIVITY BAR (activity-bar slot) — see ActivityBar.tsx. Earlier revisions
    // used 'toolbar-button' (TopBar) and 'button-group'.
    const bar = plugin.slots.filter((s) => s.slot === 'activity-bar');
    expect(bar).toHaveLength(1);
    expect(bar[0].order).toBe(60);
    expect(typeof bar[0].component).toBe('function');
  });

  it('registers the no-data notice in messages and write notices in overlay', () => {
    const plugin = new ConnectPlugin();
    const overlays = plugin.slots.filter((s) => s.slot === 'overlay');
    expect(overlays.map((s) => s.visibilityId)).toEqual([
      'connect-write-refused-banner',
      'connect-write-gate-notice',
    ]);
    const messages = plugin.slots.filter((s) => s.slot === 'messages');
    expect(messages.map((s) => s.visibilityId)).toEqual(['connect-no-data-notice']);
    expect(messages[0].order).toBe(8);
    expect(typeof messages[0].component).toBe('function');
    expect(messages[0].visibilityRule).toBeUndefined();
    for (const overlay of overlays) {
      expect(typeof overlay.component).toBe('function');
      expect(overlay.visibilityRule).toBeUndefined();
    }
  });

  it('should have order 55 for plugin priority', () => {
    const plugin = new ConnectPlugin();
    expect(plugin.order).toBe(55);
  });

  it('chooses the Realtime raster at the stream owner and restores it when model values are refused', () => {
    resetConnectDocumentLease();
    const plugin = new ConnectPlugin();
    const setFlushIntervalMs = vi.fn();
    const owner = plugin as unknown as { viewer: object; wsStream: object; syncStream(): void };
    owner.viewer = {};
    owner.wsStream = { setFlushIntervalMs, setDocumentLeaseGate: vi.fn() };
    try {
      applyConnectPerformanceFromHealth('Realtime');
      owner.syncStream();
      expect(setFlushIntervalMs).toHaveBeenLastCalledWith(4);
      configureDocumentLease(true);
      setConnectWebDocument({ projectId: null, documentId: 'other' });
      owner.syncStream();
      expect(setFlushIntervalMs).toHaveBeenLastCalledWith(16);
      resetConnectDocumentLease();
      applyConnectPerformanceFromHealth('High');
      owner.syncStream();
      expect(setFlushIntervalMs).toHaveBeenLastCalledWith(16);
    } finally { resetConnectPerformance(); resetConnectDocumentLease(); }
  });
});
