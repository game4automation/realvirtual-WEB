// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2620 9.8: a follower compares the snapshot DocRef with what it loaded and applies nothing
// when they differ ("Different document than the leader" / "Leader model changed").
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { compareDocRef, DOC_CHECK_MESSAGES, type LoadedDoc } from '../src/core/multiuser/rv-mu-follower-applier';
import type { DocRef } from '../src/core/multiuser/rv-mu-protocol';
import { buildGuestReloadUrl } from '../src/core/multiuser/rv-mu-model-share';
import { muApplierFixture } from './helpers/mu-applier-fixture';

const REV = 'a'.repeat(64);
const blobDoc = (rev = REV): DocRef => ({ kind: 'connect-blob', revision: `sha256:${rev}`, shareId: 'K7QX2M', shareKeyId: 'sk1' });
const urlDoc = (documentId = 'd'): DocRef => ({ kind: 'url', projectId: 'p', documentId, revision: '', url: 'http://x/' });

describe('compareDocRef (plan-2620 9.8)', () => {
  it.each<[string, DocRef, LoadedDoc, string]>([
    ['blob guest, same rev', blobDoc(), { kind: 'blob', revision: REV }, 'ok'],
    ['blob guest, rev case-insensitive', blobDoc(REV.toUpperCase()), { kind: 'blob', revision: REV }, 'ok'],
    ['blob guest, leader re-provided', blobDoc('b'.repeat(64)), { kind: 'blob', revision: REV }, 'leader-model-changed'],
    ['blob guest, leader shares a url document', urlDoc(), { kind: 'blob', revision: REV }, 'different-document'],
    ['own project, same document', urlDoc(), { kind: 'document', projectId: 'p', documentId: 'd' }, 'ok'],
    ['own project, other document', urlDoc('other'), { kind: 'document', projectId: 'p', documentId: 'd' }, 'different-document'],
    ['own project, other project', urlDoc(), { kind: 'document', projectId: 'q', documentId: 'd' }, 'different-document'],
    ['own project vs blob share (unverifiable, as before)', blobDoc(), { kind: 'document', projectId: 'p', documentId: 'd' }, 'ok'],
    ['nothing loaded', urlDoc(), null, 'ok'],
  ])('%s', (_label, doc, loaded, verdict) => expect(compareDocRef(doc, loaded)).toBe(verdict));

  it('has English messages for both mismatch states', () => {
    expect(DOC_CHECK_MESSAGES['different-document']).toMatch(/^Different document than the leader/);
    expect(DOC_CHECK_MESSAGES['leader-model-changed']).toMatch(/^Leader model changed/);
  });
});

describe('FollowerApplier document check (plan-2620 9.8)', () => {
  beforeEach(() => { _resetFollowerBootForTests(true); });
  afterEach(() => { resetSlotAuthority(); _resetFollowerBootForTests(null); });

  it('applies no snapshot or delta for another document, then applies the matching one', async () => {
    let loaded: LoadedDoc = { kind: 'document', projectId: 'p', documentId: 'mine' };
    const onDocCheck = vi.fn();
    const f = muApplierFixture({ options: { loadedDoc: () => loaded, onDocCheck } });
    try {
      f.store.register('Run', 'Cell/Run', false, 'PLCOutputBool');
      f.mode.enter(); f.applier.expectSnapshot();
      // The test sender's snapshot names { projectId: 'p', documentId: 'd' }.
      await f.apply(f.sender.snapshot({ signals: [{ name: 'Run', value: true }] }));
      expect(f.store.get('Run')).toBe(false);
      expect(onDocCheck).toHaveBeenLastCalledWith('different-document', expect.objectContaining({ documentId: 'd' }));
      await f.apply(f.sender.signalDelta([{ name: 'Run', value: true }]));
      expect(f.store.get('Run')).toBe(false);

      loaded = { kind: 'document', projectId: 'p', documentId: 'd' };
      await f.apply(f.sender.snapshot({ signals: [{ name: 'Run', value: true }] }));
      expect(onDocCheck).toHaveBeenLastCalledWith('ok', expect.anything());
      expect(f.store.get('Run')).toBe(true);
    } finally { f.dispose(); }
  });

  it('a blob guest sees "Leader model changed" and gets a reload link with the new sk/rev and the kept fragment', async () => {
    const onDocCheck = vi.fn();
    const f = muApplierFixture({ options: { loadedDoc: () => ({ kind: 'blob', revision: REV }), onDocCheck } });
    try {
      f.mode.enter(); f.applier.expectSnapshot();
      const changed = blobDoc('c'.repeat(64));
      await f.apply(f.sender.snapshot({ doc: changed }));
      expect(onDocCheck).toHaveBeenCalledWith('leader-model-changed', changed);
      const href = buildGuestReloadUrl(
        'http://192.168.0.112:5101/?glb=x&glbKind=rvmu&sk=old&rev=' + REV + '&server=ws%3A%2F%2F192.168.0.112%3A5101%2Fmultiuser&joinCode=K7QX2M&role=follower&muRole=follower',
        { kind: 'connect-blob', revision: `sha256:${'c'.repeat(64)}`, shareId: 'K7QX2M', shareKeyId: 'sk2' },
        { url: 'http://192.168.0.112:5101/multiuser/blob/K7QX2M', shareId: 'K7QX2M', shareKeyId: 'sk1', revision: REV, roomKey: 'room-key', sessionSecret: 'secret' },
      )!;
      const url = new URL(href);
      expect(url.searchParams.has('sk')).toBe(false);
      expect(url.searchParams.get('glbKind')).toBe('rvmu-stream');
      expect(url.searchParams.get('rev')).toBe('c'.repeat(64));
      expect(url.searchParams.get('glb')).toBe(`rvmu-stream:${'c'.repeat(64)}`);
      expect(url.searchParams.get('muRole')).toBe('follower');
      const hash = new URLSearchParams(url.hash.slice(1));
      expect(hash.get('rk')).toBe('room-key'); expect(hash.get('k')).toBe('secret');
      expect(url.search).not.toMatch(/room-key|secret/);
    } finally { f.dispose(); }
  });
});
