// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * mcp-tab-report.node.test.ts — plan-2400 Phase 3: what a tab reports about itself in `viewer_status`.
 * Display data only (the seat is as THIS tab sees it); names are capped; paths and contents never appear.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { readTabReport, sameTabReport, tabSeatState, TAB_REPORT_MAX_LENGTH } from '../src/plugins/mcp-bridge/rv-mcp-tab-report';
import {
  configureConnectWriteSeat, resetConnectWriteSeat, updateConnectWriteSeat,
} from '../src/core/hmi/connect-write-seat';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';

const viewer = (extra: Record<string, unknown> = {}) => ({
  modes: { activeMode: 'viewer' },
  getPlugin: (id: string) => (id === 'multiuser' ? { isFollowingSharedView: extra.follows === true } : undefined),
}) as never;

afterEach(() => { resetConnectWriteSeat(); setSceneStore(null as never); });

describe('tab report', () => {
  it('seat is n/a without a CONNECT write path, then mine / elsewhere / none as the seat store says', () => {
    expect(tabSeatState()).toBe('n/a');
    configureConnectWriteSeat();
    expect(tabSeatState()).toBe('none');
    updateConnectWriteSeat({ type: 'write_seat', max: 1, used: 1, mine: true, generation: 1 });
    expect(tabSeatState()).toBe('mine');
    updateConnectWriteSeat({ type: 'write_seat', max: 1, used: 1, mine: false, holder: 'session:x', generation: 2 });
    expect(tabSeatState()).toBe('elsewhere');
    updateConnectWriteSeat({ type: 'write_seat', max: 1, used: 0, mine: false, generation: 3 });
    expect(tabSeatState()).toBe('none');
  });

  it('carries project, document, mode and follower; leaves out what is not known', () => {
    setSceneStore({ openDocumentId: 'scn_1', getSnapshot: () => ({ saved: { name: 'Cell A' } }) } as never);
    expect(readTabReport(viewer({ follows: true }), 'Demo Plant'))
      .toEqual({ project: 'Demo Plant', document: 'Cell A', mode: 'viewer', follower: true, seat: 'n/a' });
    setSceneStore(null as never);
    expect(readTabReport(viewer(), null)).toEqual({ mode: 'viewer', follower: false, seat: 'n/a' });
    expect(readTabReport(null, undefined)).toEqual({ follower: false, seat: 'n/a' });
  });

  it('falls back to the row id when the document has no name, trims and caps long names', () => {
    setSceneStore({ openDocumentId: 'scn_7', getSnapshot: () => ({ saved: null }) } as never);
    expect(readTabReport(viewer(), '  ').document).toBe('scn_7');
    expect(readTabReport(viewer(), 'p'.repeat(1000)).project).toHaveLength(TAB_REPORT_MAX_LENGTH);
  });

  it('compares reports field by field', () => {
    const a = readTabReport(viewer(), 'P');
    expect(sameTabReport(a, { ...a })).toBe(true);
    expect(sameTabReport(a, { ...a, seat: 'mine' })).toBe(false);
    expect(sameTabReport(a, { ...a, document: 'D' })).toBe(false);
    expect(sameTabReport(null, a)).toBe(false);
  });
});
