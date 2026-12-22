// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2701 review fixes 3 and 6 — the project browser's ONE "New…" (R-ADD).
 *
 *  - Fix 6: an empty folder shows exactly one New… (filled, in the empty state), a
 *    folder with content exactly one (outlined, at the bottom); only that button
 *    reports `aria-expanded`.
 *  - Fix 3: the real menu gives "Document" the start focus (the folder note is a
 *    ListSubheader), arrow keys move between the entries, Enter runs one, Escape
 *    closes and hands the focus back to the New… button.
 *
 * The hook is the one `ProjectsDashboardHost` uses; the grid is the real
 * `ProjectFolderContents`.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ProjectFolderContents } from '../src/core/hmi/projects/ProjectFolderContents';
import { useFolderNewAction, type FolderNewEntry } from '../src/core/hmi/projects/folder-new-action';
import HOST_SOURCE from '../src/core/hmi/projects/ProjectsDashboardHost.tsx?raw';

afterEach(cleanup);

function Harness({ empty, entries, writable = true }: { empty: boolean; entries: FolderNewEntry[]; writable?: boolean }) {
  const folderNew = useFolderNewAction({ empty, writable, folderLabel: 'Parts/', entries });
  const folders = empty ? [] : [{ key: 'Parts/Sub', name: 'Sub', onOpen: () => {}, menuActions: [] }];
  return <>
    <ProjectFolderContents cards={[]} folders={folders} emptyMessage="This folder is empty." emptyAction={folderNew.emptyAction} />
    {folderNew.footer}
    {folderNew.menu}
  </>;
}

const newButtons = () => screen.queryAllByRole('button', { name: 'New…' });
function entries() {
  const document = vi.fn(), connect = vi.fn(), folder = vi.fn();
  return {
    document, connect, folder,
    list: [{ label: 'Document', run: document }, { label: 'CONNECT configuration', run: connect }, { label: 'Folder', run: folder }],
  };
}

describe('folder New… (plan-2701 R-ADD, review fixes 3 + 6)', () => {
  it('an empty folder renders exactly one New…, filled, and only it reports the open menu', () => {
    const { list } = entries();
    render(<Harness empty entries={list} />);
    expect(newButtons()).toHaveLength(1);
    const trigger = screen.getByTestId('folder-new-empty');
    expect(trigger.className).toContain('MuiButton-contained');
    expect(screen.queryByTestId('folder-new')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelectorAll('[aria-expanded="true"][data-rv-add-action]')).toHaveLength(1);
  });

  it('a folder with content renders exactly one New…, outlined at the bottom', () => {
    const { list } = entries();
    render(<Harness empty={false} entries={list} />);
    expect(newButtons()).toHaveLength(1);
    const trigger = screen.getByTestId('folder-new');
    expect(trigger.className).toContain('MuiButton-outlined');
    expect(screen.queryByTestId('folder-new-empty')).toBeNull();
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });

  it('closes the menu when the folder turns non-empty, and still shows one New…', () => {
    const { list } = entries();
    const view = render(<Harness empty entries={list} />);
    fireEvent.click(screen.getByTestId('folder-new-empty'));
    expect(screen.getByRole('menu')).toBeTruthy();
    view.rerender(<Harness empty={false} entries={list} />);
    expect(newButtons()).toHaveLength(1);
    expect(screen.getByTestId('folder-new').getAttribute('aria-expanded')).toBe('false');
  });

  it('start focus on Document, arrows move, Enter runs, Escape returns the focus to New…', async () => {
    const { list, document: runDocument, connect } = entries();
    render(<Harness empty={false} entries={list} />);
    const trigger = screen.getByTestId('folder-new');
    trigger.focus();
    fireEvent.click(trigger);
    const menu = await screen.findByRole('menu');
    // The folder note is shown but is not a menu item and takes no focus.
    expect(menu.textContent).toContain('In Parts/');
    expect(screen.getAllByRole('menuitem').map(i => i.textContent)).toEqual(['Document', 'CONNECT configuration', 'Folder']);
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Document'));

    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toBe('CONNECT configuration');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement?.textContent).toBe('Document');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    // Wraps to the last entry, never onto the folder note.
    expect(document.activeElement?.textContent).toBe('Folder');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toBe('CONNECT configuration');

    // Enter on a MenuItem is its click (ButtonBase), exactly once.
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(runDocument).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

    // Escape closes without running anything and returns the focus.
    trigger.focus();
    fireEvent.click(trigger);
    await screen.findByRole('menu');
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Document'));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(runDocument).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('the host renders the New… only through this hook (no second, hand-built New…)', () => {
    expect(HOST_SOURCE).toContain('useFolderNewAction(');
    expect(HOST_SOURCE).toContain('emptyAction={folderNew.emptyAction}');
    expect(HOST_SOURCE).toContain('{folderNew.footer}');
    expect(HOST_SOURCE).not.toContain('label="New…"');
  });
});
