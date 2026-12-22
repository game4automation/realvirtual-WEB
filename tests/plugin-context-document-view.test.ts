// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { ModeManager, type ModeHost } from '../src/core/rv-mode-manager';
import { PluginContextImpl } from '../src/core/rv-plugin-context';
import { getViewBootRequest, initializeViewBoot } from '../src/core/rv-view-boot';

function fixture() {
  const modes = new ModeManager({
    viewer: {} as never,
    pluginsForMode: () => ({ enable: [], disable: [], activateHooks: [], deactivateHooks: [] }),
    enablePlugin: vi.fn(), disablePlugin: vi.fn(), callPlugin: vi.fn(), setContext: vi.fn(), emit: vi.fn(),
  } satisfies ModeHost);
  for (const id of ['hmi', 'viewer', 'editor']) modes.register({ id, label: id });
  modes.setMode('editor');
  const viewer = { modes };
  initializeViewBoot(viewer, { restricted: false, entry: null });
  return { viewer, modes, context: new PluginContextImpl(viewer as never) };
}

describe('document view lock ownership', () => {
  it('restores an HMI kiosk lock on release and preserves it across teacher view and document switches', () => {
    const { viewer, modes, context } = fixture();
    modes.lock('hmi', { source: 'deployment' });
    const restricted = context.setDocumentView({ restricted: true, entry: null });
    expect(modes.lockedMode).toBe('viewer');
    restricted();
    expect(modes.lockedMode).toBe('hmi');
    expect(modes.activeMode).toBe('hmi');
    const teacher = context.setDocumentView({ restricted: false, entry: null });
    expect(getViewBootRequest(viewer).restricted).toBe(false);
    expect(modes.lockedMode).toBe('hmi');
    teacher();
    const nextDocument = context.setDocumentView({ restricted: true, entry: null });
    expect(modes.lockedMode).toBe('viewer');
    nextDocument();
    expect(modes.lockedMode).toBe('hmi');
  });

  it('never takes ownership of an existing URL viewer lock, including during unlock', () => {
    const { modes, context } = fixture();
    modes.lock('viewer', { source: 'deployment' });
    const revision = modes.lockRevision;
    const first = context.setDocumentView({ restricted: true, entry: null });
    first();
    const teacher = context.setDocumentView({ restricted: false, entry: null });
    expect(modes.lockRevision).toBe(revision);
    expect(modes.activeMode).toBe('viewer');
    expect(modes.lockedMode).toBe('viewer');
    teacher();
    const next = context.forPlugin('next-document').setDocumentView({ restricted: true, entry: null });
    first(); teacher(); next();
    expect(modes.lockedMode).toBe('viewer');
    expect(modes.lockRevision).toBe(revision);
  });

  it('releases the preceding document lease and ignores its stale disposer', () => {
    const { viewer, modes, context } = fixture();
    const first = context.setDocumentView({ restricted: true, entry: 'first' });
    const next = context.forPlugin('next-document').setDocumentView({ restricted: true, entry: 'next' });
    first();
    expect(getViewBootRequest(viewer)).toEqual({ restricted: true, entry: 'next' });
    expect(modes.lockedMode).toBe('viewer');
    next(); next();
    expect(modes.lockedMode).toBeNull();
    expect(modes.activeMode).toBe('editor');
    expect(getViewBootRequest(viewer)).toEqual({ restricted: false, entry: null });
  });

  it.each(['viewer', 'hmi'])('does not release a later external %s lock', replacement => {
    const { modes, context } = fixture();
    const release = context.setDocumentView({ restricted: true, entry: null });
    modes.lock(replacement, { source: 'deployment' });
    release();
    expect(modes.lockedMode).toBe(replacement);
    expect(modes.activeMode).toBe(replacement);
  });
});
