// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { isGlbDocumentPath, openInEditorItem, type OpenInEditorState } from '../src/core/hmi/projects/open-in-editor-menu';

const project = { id: 'mine' };
const enabled: OpenInEditorState = () => true;
const refused: OpenInEditorState = () => ({ reason: 'Command refusal, verbatim.' });

describe('open in editor menu rule (plan-2401 Phase 2)', () => {
  it('shows the entry for a GLB document of the open project', () => {
    expect(openInEditorItem({ id: 'd', path: 'models/A.GLB' }, project, enabled)).toEqual({
      key: 'open-in-editor', label: 'Open in editor', documentId: 'd',
    });
  });

  it('is no candidate: other files, reference files, inert rows, no project, no id', () => {
    const state = vi.fn(enabled);
    expect(openInEditorItem({ id: 'd', path: 'knowledge/x.md' }, project, state)).toBeNull();
    expect(openInEditorItem({ id: 'd', path: 'a.glb' }, project, state, { isRefFile: true })).toBeNull();
    expect(openInEditorItem({ id: 'd', path: 'a.glb' }, project, state, { isInert: true })).toBeNull();
    expect(openInEditorItem({ id: 'd', path: 'a.glb' }, null, state)).toBeNull();
    expect(openInEditorItem({ path: 'a.glb' }, project, state)).toBeNull();
    expect(openInEditorItem(null, project, state)).toBeNull();
    expect(state).not.toHaveBeenCalled();
  });

  it('disables with the command refusal as the reason instead of hiding', () => {
    expect(openInEditorItem({ id: 'd', path: 'a.glb' }, project, refused)).toEqual({
      key: 'open-in-editor', label: 'Open in editor', documentId: 'd', disabled: true, reason: 'Command refusal, verbatim.',
    });
  });

  it('recognises GLB paths case-insensitively', () => {
    expect(isGlbDocumentPath('a.glb')).toBe(true);
    expect(isGlbDocumentPath('a.GLB ')).toBe(true);
    expect(isGlbDocumentPath('a.glb.json')).toBe(false);
    expect(isGlbDocumentPath(undefined)).toBe(false);
  });
});
