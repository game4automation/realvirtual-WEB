// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { bindFixture, enterEditor, settleEditor } from './helpers/bind-admission-fixture';
import { isReceiverEditLocked, provisionReceiverRestrictions, settleReceiverRestrictions,
  receiverRestrictionsOf, setReceiverRestrictions, RECEIVER_EDIT_REFUSAL } from '../src/core/share/rv-receiver-restrictions';
const boot = bindFixture();
describe('plan-2650 9.8: canonical receiver state and system mode paths', { timeout: 120_000 }, () => {
  it('provisional restriction refuses, authoritative unlock permits a real bind', async () => {
    const w = await boot(); provisionReceiverRestrictions(2650);
    expect(isReceiverEditLocked()).toBe(true);
    expect(await w.viewer.modes.requestMode('editor')).toBe(false);
    expect(w.viewer.modes.lastRefusal).toBe(RECEIVER_EDIT_REFUSAL);
    settleReceiverRestrictions(2650, { edit: false, export: false }, true);
    expect(isReceiverEditLocked()).toBe(false);
    expect((await enterEditor(w)).document).toBe(w.store.document);
  });
  it.each([{ receiver: false, released: true }, { receiver: true, released: false }])('metadata alone does not lock: %j', async provenance => {
    const w = await boot();
    setReceiverRestrictions(receiverRestrictionsOf({ ...provenance, settings: { ShareEditLocked: true } }));
    expect(isReceiverEditLocked()).toBe(false);
    expect((await enterEditor(w)).document).toBe(w.store.document);
  });
  it.each(['deployment', 'restricted'] as const)('%s lock keeps mode semantics but grants no bind permission', async source => {
    const w = await boot(); setReceiverRestrictions({ edit: true, export: false });
    const bind = vi.spyOn(w.store, 'beginProjectionHandover');
    expect(await w.viewer.modes.lock('editor', { source })).toBe(true);
    await settleEditor(w);
    expect(w.viewer.modes.activeMode).toBe('editor'); expect(w.viewer.modes.lockedMode).toBe('editor');
    expect(bind).not.toHaveBeenCalled(); expect(w.store.projectionSuspended).toBe(false);
    w.viewer.modes.unlock(); await w.viewer.modes.setModeAsync('hmi'); await settleEditor(w);
    expect(await w.viewer.modes.requestMode('editor')).toBe(false);
    expect(w.viewer.modes.lastRefusal).toBe(RECEIVER_EDIT_REFUSAL);
  });
  it('restore bypass survives feature await, the next explicit entry is checked again', async () => {
    const w = await boot(); setReceiverRestrictions({ edit: true, export: false });
    localStorage.setItem('rv-active-mode', 'editor');
    const bind = vi.spyOn(w.store, 'beginProjectionHandover');
    const committed: string[] = [];
    w.viewer.on('mode-changed', e => { committed.push(e.to); });
    const tail = w.viewer.features.ensure.bind(w.viewer.features);
    // restore() itself is fire-and-forget; the feature promise and event prove
    // the deferred path completed before the private lifecycle is inspected.
    w.viewer.modes.restore();
    await tail('asset-editor', 'mode:editor');
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await settleEditor(w);
    expect(committed).toContain('editor'); expect(bind).not.toHaveBeenCalled();
    await w.viewer.modes.setModeAsync('hmi'); await settleEditor(w);
    expect(await w.viewer.modes.requestMode('editor')).toBe(false);
    expect(w.viewer.modes.lastRefusal).toBe(RECEIVER_EDIT_REFUSAL);
  });
});
