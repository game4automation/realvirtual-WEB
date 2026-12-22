// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * folder-new-action.tsx — the ONE "New…" of the project browser's folder view
 * (plan-2701 R-ADD, review fixes 3 and 6).
 *
 * The folder in view can make a document, a CONNECT configuration or a folder.
 * There is exactly one New… on screen:
 *  - an empty folder: filled, inside the grid's empty state (R-ADD (c));
 *  - otherwise: outlined, fixed at the bottom of the folder view (R-ADD (b)).
 * So only the button that is really there reports `aria-expanded` for the menu.
 *
 * The menu names the target folder first (plan-716 §2.6) as a `ListSubheader`,
 * which MUI's menu skips for its start focus and arrow keys: "Document" gets the
 * focus, Escape returns it to the New… button.
 */

import { useState, type MouseEvent, type ReactNode } from 'react';
import { Box, ListSubheader, Menu, MenuItem } from '@mui/material';
import { AddActionButton } from '../rv-add-action-button';

/** One kind of thing the folder can make. */
export interface FolderNewEntry {
  label: string;
  run: () => void;
  disabled?: boolean;
}

export interface FolderNewActionOptions {
  /** The folder grid shows its empty state (and the project is writable). */
  empty: boolean;
  writable: boolean;
  /** Where the new item lands, e.g. "the project root" or "Parts/". */
  folderLabel: string;
  entries: readonly FolderNewEntry[];
}

export interface FolderNewAction {
  /** For `ProjectFolderContents.emptyAction`; `null` unless the folder is empty. */
  emptyAction: ReactNode;
  /** The fixed bottom row; `null` while the empty state carries the New…. */
  footer: ReactNode;
  /** The menu both placements open. */
  menu: ReactNode;
}

export function useFolderNewAction({ empty, writable, folderLabel, entries }: FolderNewActionOptions): FolderNewAction {
  // The anchor remembers which placement opened the menu: when the folder turns
  // empty or non-empty, that button is gone, and the menu closes with it.
  const [opened, setOpened] = useState<{ el: HTMLElement; empty: boolean } | null>(null);
  const anchor = opened && opened.empty === empty ? opened.el : null;
  const setAnchor = (el: HTMLElement | null) => setOpened(el ? { el, empty } : null);
  const open = (e: MouseEvent<HTMLButtonElement>) => setAnchor(e.currentTarget);
  const emptyAction = empty
    ? <AddActionButton label="New…" variant="primary" menuOpen={!!anchor} onClick={open} data-testid="folder-new-empty" />
    : null;
  const footer = empty ? null : (
    <Box sx={{ flexShrink: 0, borderTop: '1px solid rgba(255,255,255,0.06)' }}>
      <AddActionButton label="New…" menuOpen={!!anchor} disabled={!writable}
        disabledReason="This project is read-only." data-testid="folder-new" onClick={open} />
    </Box>
  );
  const menu = (
    <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)}>
      <ListSubheader disableSticky
        sx={{ px: 2, py: 0.5, fontSize: 11, lineHeight: 1.5, color: 'text.secondary', bgcolor: 'transparent' }}>
        In {folderLabel}
      </ListSubheader>
      {entries.map(({ label, run, disabled }) => (
        <MenuItem key={label} disabled={disabled} sx={{ fontSize: 13 }}
          onClick={() => { setAnchor(null); run(); }}>{label}</MenuItem>
      ))}
    </Menu>
  );
  return { emptyAction, footer, menu };
}
