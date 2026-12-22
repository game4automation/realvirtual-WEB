// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { draftRowsOf, isDraftDocument, projectRowsWithBrowser } from '../src/core/drafts/drafts-verbs';

describe('draft discovery', () => {
  it('qualifies the folder by its owning project', () => {
    expect(isDraftDocument('workspace-default', 'Drafts/Untitled.glb')).toBe(true);
    expect(isDraftDocument('folder', 'Drafts/Untitled.glb')).toBe(false);
    expect(isDraftDocument('workspace-default', 'Draftsmanship/a.glb')).toBe(false);
    expect(isDraftDocument('workspace-default', 'Other/Drafts/a.glb')).toBe(false);
    expect(draftRowsOf(null)).toEqual([]);
  });
  it('keeps the browser exactly once, first, and without management actions', () => {
    const browser = { id: 'workspace-default', canManage: true, canUnlink: true };
    const rows = [{ id: 'folder' }, browser, { id: 'alias', projectId: browser.id }];
    expect(projectRowsWithBrowser(rows, browser)).toEqual([
      { ...browser, canManage: false, canUnlink: false }, { id: 'folder' },
    ]);
    expect(rows).toHaveLength(3);
    expect(projectRowsWithBrowser([], browser)).toHaveLength(1);
  });
});
