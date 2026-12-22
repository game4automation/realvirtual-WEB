// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2284 R2 #5 (BLOCKER) / contract-signals R8 — the model's CONNECT project file is part of the
 * journaled rename completion: after every CONNECT move (apply, undo, redo, rollback, lost-answer
 * re-check) the coordinator awaits the file's settle; a file that was not written turns `committed`
 * into `partial` — never "ok" — and the journal records it.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { field, makeRenameFixture, node, plc, planIn, type RenameFixture } from './helpers/signal-rename-fixture';
import { setSignalRenameFileSettle } from '../src/core/engine/rv-signal-rename-coordinator';

type ConnectFileSettleResult = { ok: true } | { ok: false; reason: string };

function build(settle: () => Promise<ConnectFileSettleResult | null>): RenameFixture & { settles: number } {
  const f = makeRenameFixture((root) => {
    node('Start', root, plc('PLCInputBool', 'DB.Start'));
    node('Sensor', root, { WebSensor: { SignalBool: 'DB.Start' } });
  }, { connectNames: ['DB.Start'] }) as RenameFixture & { settles: number };
  f.settles = 0;
  setSignalRenameFileSettle(() => { f.settles++; return settle(); });
  f.store.set('DB.Start', true);
  return f;
}

afterEach(() => setSignalRenameFileSettle(null));

describe('rename + the LAZILY installed seam (no env port, as in the app)', () => {
  function plain(): RenameFixture {
    const f = makeRenameFixture((root) => {
      node('Start', root, plc('PLCInputBool', 'DB.Start'));
    }, { connectNames: ['DB.Start'] });
    f.store.set('DB.Start', true);
    return f;
  }

  it('without push mode (no seam) the coordinator runs exactly as before', async () => {
    const f = plain();
    const r = await f.coordinator.apply(await planIn(f, 'Asset/Start', 'DB.Go'));
    expect(r.status).toBe('committed');
    expect(f.coordinator.entry(r.journalId!)!.fileSaved).toBeUndefined();
  });

  it('a seam set by the push-mode module that reports an unsaved file → partial (R2 #5)', async () => {
    setSignalRenameFileSettle(async () => ({ ok: false, reason: 'Gateway was changed elsewhere' }));
    const f = plain();
    const r = await f.coordinator.apply(await planIn(f, 'Asset/Start', 'DB.Go'));
    expect(r.status).toBe('partial');
    expect(r.reason).toMatch(/not saved: Gateway was changed elsewhere/);
    setSignalRenameFileSettle(async () => ({ ok: true }));
    const f2 = plain();
    expect((await f2.coordinator.apply(await planIn(f2, 'Asset/Start', 'DB.Go'))).status).toBe('committed');
  });
});

describe('rename + linked CONNECT project file (plan-2284 R2 #5)', () => {
  it('file written → committed, journal records fileSaved', async () => {
    const f = build(async () => ({ ok: true }));
    const result = await f.coordinator.apply(await planIn(f, 'Asset/Start', 'DB.Go'));
    expect(result.status).toBe('committed');
    const entry = f.coordinator.entry(result.journalId!)!;
    expect(entry.fileSaved).toBe(true);
    expect(f.settles).toBe(1);
  });

  it('file NOT written → partial (never committed), reason visible, journal says so', async () => {
    const f = build(async () => ({ ok: false, reason: 'The project file was changed elsewhere' }));
    const result = await f.coordinator.apply(await planIn(f, 'Asset/Start', 'DB.Go'));
    expect(result.status).toBe('partial');
    expect(result.reason).toMatch(/CONNECT project file was not saved: The project file was changed elsewhere/);
    const entry = f.coordinator.entry(result.journalId!)!;
    expect(entry.state).toBe('committed'); // model + CONNECT did rename; undo stays possible
    expect(entry.fileSaved).toBe(false);
    // The model and the gateway really were renamed.
    expect(field(f, 'Asset/Start', 'PLCInputBool', 'Name')).toBe('DB.Go');
    expect(f.connect.names.has('DB.Go')).toBe(true);
  });

  it('a settle that throws is a partial, not a crash', async () => {
    const f = build(async () => { throw new Error('disk gone'); });
    const result = await f.coordinator.apply(await planIn(f, 'Asset/Start', 'DB.Go'));
    expect(result.status).toBe('partial');
    expect(result.reason).toMatch(/disk gone/);
  });

  it('no file linked (settle → null) → committed as before', async () => {
    const f = build(async () => null);
    const result = await f.coordinator.apply(await planIn(f, 'Asset/Start', 'DB.Go'));
    expect(result.status).toBe('committed');
    expect(f.coordinator.entry(result.journalId!)!.fileSaved).toBeUndefined();
  });

  it('undo and redo settle the file too; a failed save is recorded on the entry', async () => {
    let next: ConnectFileSettleResult = { ok: true };
    const f = build(async () => next);
    const result = await f.coordinator.apply(await planIn(f, 'Asset/Start', 'DB.Go'));
    expect(result.status).toBe('committed');
    next = { ok: false, reason: 'Saving was interrupted.' };
    await f.asset.undo();
    expect(f.asset.lastHistoryInterception?.verdict).toBe('handled');
    const entry = f.coordinator.entry(result.journalId!)!;
    expect(f.settles).toBe(2);
    expect(entry.fileSaved).toBe(false);
    expect(entry.error).toMatch(/CONNECT project file not saved: Saving was interrupted/);
    next = { ok: true };
    await f.asset.redo();
    expect(f.settles).toBe(3);
    expect(entry.fileSaved).toBe(true);
  });

  it('rollback after a later step fails puts CONNECT back AND settles the file', async () => {
    const f = build(async () => ({ ok: true }));
    f.assetTarget.failField = 'SignalBool';
    const result = await f.coordinator.apply(await planIn(f, 'Asset/Start', 'DB.Go'));
    expect(result.status).toBe('aborted');
    expect(f.connect.names.has('DB.Start')).toBe(true);
    expect(f.settles).toBe(1);
  });

  it('lost-answer re-check that puts the gateway back settles the file', async () => {
    const f = build(async () => ({ ok: true }));
    f.connect.failNext = ['lost-pending'];
    const result = await f.coordinator.apply(await planIn(f, 'Asset/Start', 'DB.Go'));
    expect(result.status).toBe('unknown');
    const id = result.journalId!;
    const opId = f.coordinator.entry(id)!.operationId;
    f.connect.names.delete('DB.Start'); f.connect.names.add('DB.Go'); f.connect.revision++;
    f.connect.statuses.set(opId, 'committed');
    await f.coordinator.recheck(id);
    expect(f.settles).toBe(1);
    expect(f.coordinator.entry(id)!.fileSaved).toBe(true);
  });
});
