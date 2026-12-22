// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * AssetPromptDialog — the single-field prompt behind "Rename" and
 * "Collections…" for a library asset (plan-372 Phase 9).
 *
 * Kept separate from {@link SceneNameDialog} even though both are one text
 * field: the two operate on different objects with different validity rules,
 * and a shared "generic text dialog" would immediately need a flag for every
 * difference. This one accepts an empty value for `collections` — clearing an
 * asset's collections is a legitimate thing to want — but not for a rename,
 * where an empty name has no meaning.
 */

import {
  Button,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  TextField,
} from '@mui/material';
import { RvDialog } from '../RvDialog';

export interface AssetPromptState {
  /**
   * `renameNode` is the same prompt for a card in the folder-contents grid
   * (Lauf 13): a different write path at the caller, an identical question here.
   */
  kind: 'renameAsset' | 'collections' | 'renameNode' | 'newDocument';
  /**
   * Asset path relative to `library/` — or a tree path, for `renameNode` — or,
   * for `newDocument`, the project-relative folder the document is created in
   * (user report 2026-10-20: a new document asks for its name FIRST, instead
   * of appearing as "Untitled" to be renamed afterwards).
   */
  relPath: string;
  value: string;
}

export interface AssetPromptDialogProps {
  state: AssetPromptState | null;
  onChange: (next: AssetPromptState | null) => void;
  onSubmit: () => void;
}

export function AssetPromptDialog({ state, onChange, onSubmit }: AssetPromptDialogProps) {
  const isCreate = state?.kind === 'newDocument';
  const isRename = state?.kind === 'renameAsset' || state?.kind === 'renameNode';
  const isName = isRename || isCreate;
  // Clearing collections is meaningful; clearing a file name is not.
  const canSubmit = !isName || (state?.value.trim().length ?? 0) > 0;

  return (
    <RvDialog open={state !== null} onClose={() => onChange(null)} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ fontSize: 14, fontWeight: 600 }}>
        {isCreate ? 'New document' : isRename ? 'Rename asset' : 'Collections'}
      </DialogTitle>
      <DialogContent>
        {!isName && (
          <DialogContentText sx={{ fontSize: 12 }}>
            Comma-separated. Leave empty to remove this asset from all collections.
          </DialogContentText>
        )}
        <TextField
          autoFocus
          fullWidth
          size="small"
          label={isCreate ? 'Name' : isRename ? 'File name' : 'Collections'}
          value={state?.value ?? ''}
          onChange={(e) => onChange(state ? { ...state, value: e.target.value } : state)}
          // The proposed name is selected, so typing replaces it at once.
          onFocus={isName ? (e) => e.target.select() : undefined}
          onKeyDown={(e) => { if (e.key === 'Enter' && canSubmit) onSubmit(); }}
          sx={{ mt: isName ? 1 : 2 }}
        />
      </DialogContent>
      <DialogActions>
        <Button size="small" onClick={() => onChange(null)} sx={{ textTransform: 'none' }}>
          Cancel
        </Button>
        <Button
          size="small"
          variant="contained"
          disabled={!canSubmit}
          onClick={onSubmit}
          data-testid="asset-prompt-confirm"
          sx={{ textTransform: 'none' }}
        >
          {isCreate ? 'Create' : isRename ? 'Rename' : 'Save'}
        </Button>
      </DialogActions>
    </RvDialog>
  );
}
