// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * SceneConfirmDialog — "Unsaved changes" modal raised when the user is about
 * to switch models (or close the workspace) while the active working scene
 * has unsaved edits. Offers Save / Discard / Cancel.
 *
 * For working scenes that have no saved id yet, the primary action becomes
 * "Save as…" (since there is no saved id to overwrite).
 */

import {
  Box,
  Button,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
} from '@mui/material';
import { RvDialog } from '../RvDialog';

/** How far a guard dialog sits above the default modal layer (see `aboveModals`). */
export const GUARD_Z_OFFSET = 10;

interface SceneConfirmDialogProps {
  open: boolean;
  sceneName: string;
  /** True when the active working scene has a saved id (Save overwrites).
   *  False for unsaved working scenes (Save becomes Save as…). */
  canSave: boolean;
  /**
   * Further unsaved documents to NAME, beyond `sceneName` (plan-703 §2.7.3).
   *
   * A project switch can leave more than one document behind — every frame of
   * the document stack has its own dirty bit — and "Discard" that silently
   * covered documents the dialog never mentioned would be the data loss the
   * guard exists to prevent. Empty on every path that has only a scene.
   */
  alsoUnsaved?: readonly string[];
  onSave: () => void;
  onSaveAs: () => void;
  onDiscard: () => void;
  onCancel: () => void;
  /**
   * Raise the dialog above other open modals. The project switch guard needs
   * it: it opens WHILE the dashboard's "Open project…" progress dialog is up,
   * and at an equal z-index the progress dialog covered it — the switch then
   * waited forever on a question nobody could see.
   */
  aboveModals?: boolean;
}

export function SceneConfirmDialog({
  open,
  sceneName,
  canSave,
  alsoUnsaved,
  onSave,
  onSaveAs,
  onDiscard,
  onCancel,
  aboveModals,
}: SceneConfirmDialogProps) {
  return (
    <RvDialog open={open} onClose={onCancel} maxWidth="xs" fullWidth
      sx={aboveModals ? { zIndex: theme => theme.zIndex.modal + GUARD_Z_OFFSET } : undefined}>
      <DialogTitle sx={{ fontSize: 14, fontWeight: 600 }}>Unsaved changes</DialogTitle>
      <DialogContent>
        <DialogContentText sx={{ fontSize: 13 }}>
          You have unsaved changes in <b>"{sceneName}"</b>. What would you like to do?
        </DialogContentText>
        {alsoUnsaved && alsoUnsaved.length > 0 && (
          <DialogContentText component="div" sx={{ fontSize: 13, mt: 1 }}>
            {alsoUnsaved.length === 1
              ? 'This document is also unsaved:'
              : `These ${alsoUnsaved.length} documents are also unsaved:`}
            <Box component="ul" sx={{ m: 0, mt: 0.5, pl: 2.5 }}>
              {alsoUnsaved.map((name, i) => (
                <li key={`${name}:${i}`}><b>{name}</b></li>
              ))}
            </Box>
          </DialogContentText>
        )}
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button size="small" onClick={onCancel} sx={{ textTransform: 'none', mr: 'auto' }}>
          Cancel
        </Button>
        <Button size="small" color="error" onClick={onDiscard} sx={{ textTransform: 'none' }}>
          Discard
        </Button>
        {canSave ? (
          <Button size="small" variant="contained" onClick={onSave} sx={{ textTransform: 'none' }}>
            Save
          </Button>
        ) : (
          <Button size="small" variant="contained" onClick={onSaveAs} sx={{ textTransform: 'none' }}>
            Save as…
          </Button>
        )}
      </DialogActions>
    </RvDialog>
  );
}
