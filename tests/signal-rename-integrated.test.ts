// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { field, makeRenameFixture, node, plc, planIn } from './helpers/signal-rename-fixture';

describe('single rename of an integrated placement signal (P2-10)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('refuses the single rename and never writes a runtime prefix into the local Name', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal']);
    const f = makeRenameFixture(root => {
      node('Start', node('P', root, { InstanceScope: {}, IntegratedReference: {} }), plc('PLCInputBool', 'Start'));
    });
    const plan = await planIn(f, 'Asset/P/Start', 'P.Run');
    expect(plan.ok).toBe(false);
    expect(plan.blockers.join(' ')).toContain('inside a placement');
    expect((await f.coordinator.apply(plan)).status).toBe('refused');
    expect(field(f, 'Asset/P/Start', 'PLCInputBool', 'Name')).toBe('Start');
    expect(f.store.exactNameForPath('Asset/P/Start')).toBe('P.Start');
    expect(f.asset.opCount).toBe(0);
  });

  it('keeps the existing single rename and its undo/redo when the gate is off', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const f = makeRenameFixture(root => {
      node('Start', node('P', root, { InstanceScope: {}, IntegratedReference: {} }), plc('PLCInputBool', 'Start'));
    });
    const plan = await planIn(f, 'Asset/P/Start', 'Run');
    expect(plan.ok).toBe(true);
    expect((await f.coordinator.apply(plan)).status).toBe('committed');
    expect(field(f, 'Asset/P/Start', 'PLCInputBool', 'Name')).toBe('Run');
    await f.asset.undo();
    expect(field(f, 'Asset/P/Start', 'PLCInputBool', 'Name')).toBe('Start');
    expect(f.store.exactNameForPath('Asset/P/Start')).toBe('Start');
    await f.asset.redo();
    expect(field(f, 'Asset/P/Start', 'PLCInputBool', 'Name')).toBe('Run');
    expect(f.store.exactNameForPath('Asset/P/Start')).toBe('Run');
  });
});
