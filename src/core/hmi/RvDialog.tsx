// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * RvDialog — the one shell of every modal dialog (plan-2578, contract
 * ui-surfaces W1/W4/W8/W9/W10/W12). A thin wrapper over MUI `Dialog`: MUI keeps
 * the focus trap, the portal and the focus return to the trigger (W10 — the
 * restore is MUI's default and RvDialog never disables it).
 *
 * What it adds:
 *  - **The X** top right, labelled and tooltipped "Close" (W12). It calls
 *    `onClose(event, 'closeButton')` — the dialog's existing Cancel path (W4).
 *    With `title` the X sits in a title row (DESIGN.md token Title, 600 14px
 *    1.4); without it the dialog keeps its own `DialogTitle` and the X floats in
 *    the paper's top-right corner, the title padded clear of it (a title that
 *    needs more room passes `sx={{ '& .MuiDialogTitle-root': { pr: … } }}`).
 *    The floating X is last in the DOM: the dialog's own Tab order stays.
 *  - **`forcedReason`** for a dialog that, in the given state, may not be left
 *    without an answer (terms acceptance, a running operation, a blocking gate):
 *    no X, Escape and backdrop do nothing (W4/W9). Every use is listed per file,
 *    state and reason in the guard fixture's `forcedDialogs`
 *    (`tests/fixtures/window-concept-inventory.json`), which changes only by plan.
 *  - **A consumed Escape stays consumed.** MUI ignores `defaultPrevented`
 *    (`useModal` handleKeyDown, SOL R2-1); a field inside the dialog that handles
 *    Escape itself calls `preventDefault()`, and RvDialog then does not close.
 *  - **A window-stack entry** (`kind: 'dialog'`, `ownedByMui`, modal layer)
 *    while open: the stack never closes it itself, but while it is on top an
 *    Escape closes nothing below it — a forced dialog included (W8).
 *
 * The props type makes the choice explicit: either an `onClose` (the Cancel
 * path the X, Escape and backdrop run) or a `forcedReason`.
 */

import { useEffect, useId, type ReactNode, type SyntheticEvent } from 'react';
import { Box, Dialog, DialogActions, Typography, type DialogProps } from '@mui/material';
import { WindowCloseButton } from './WindowHeader';
import { pushWindow } from './window-stack';
import { MODAL_ZINDEX } from './layout-constants';
import { FS } from './shared-sx';

/** Why a dialog has no X in a state (W4) — the guard fixture's `forcedDialogs` reasons. */
export type RvDialogForcedReason = 'terms' | 'running-operation' | 'blocking-gate';

export type RvDialogCloseReason = 'backdropClick' | 'escapeKeyDown' | 'closeButton';

export type RvDialogCloseHandler = (event: object, reason: RvDialogCloseReason) => void;

interface RvDialogBaseProps extends Omit<DialogProps, 'title' | 'onClose'> {
  /** Title row with the X. Omitted: the dialog renders its own `DialogTitle`, the X floats top right. */
  title?: ReactNode;
  /** Buttons of a `DialogActions` row after the children. */
  actions?: ReactNode;
  /** Forced answer in this state (W4): no X, Escape and backdrop do nothing. Listed in `forcedDialogs`. */
  forcedReason?: RvDialogForcedReason;
}

export type RvDialogProps = RvDialogBaseProps & (
  | { onClose: RvDialogCloseHandler }
  | { onClose?: undefined; forcedReason: RvDialogForcedReason }
);

/** True when a field or widget inside the dialog already consumed the key. */
function wasPrevented(event: object): boolean {
  const e = event as Partial<SyntheticEvent> & { defaultPrevented?: boolean; nativeEvent?: Event };
  return !!(e.defaultPrevented || e.isDefaultPrevented?.() || e.nativeEvent?.defaultPrevented);
}

/**
 * True for an Escape that ends an IME composition (W4): the key belongs to the
 * input method, not to the dialog. `keyCode 229` covers browsers that report
 * the composing key without `isComposing`.
 */
function isComposingKey(event: object): boolean {
  const e = event as { isComposing?: boolean; keyCode?: number; nativeEvent?: { isComposing?: boolean; keyCode?: number } };
  return !!(e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229 || e.nativeEvent?.keyCode === 229);
}

export function RvDialog(props: RvDialogProps) {
  const {
    title, actions, forcedReason, onClose, open, children, disableEscapeKeyDown, sx,
    'aria-labelledby': labelledByProp, ...rest
  } = props;
  const forced = forcedReason !== undefined;
  const entryId = useId();
  const titleId = useId();

  // W8: while open, nothing below the dialog takes an Escape.
  useEffect(() => {
    if (!open) return;
    return pushWindow({
      id: `rv-dialog${entryId}`,
      kind: 'dialog',
      ownedByMui: true,
      layer: MODAL_ZINDEX,
      context: 'body', // MUI portals the dialog to document.body
      // MUI owns the dialog's Escape; the stack never closes an entry it does not own.
      close: () => {},
    });
  }, [open, entryId]);

  const handleMuiClose = (event: object, reason: 'backdropClick' | 'escapeKeyDown') => {
    if (forced) return;
    if (reason === 'escapeKeyDown' && (wasPrevented(event) || isComposingKey(event))) return;
    onClose?.(event, reason);
  };

  const closeButton = (close: RvDialogCloseHandler) => (
    <WindowCloseButton onClose={(e) => close(e, 'closeButton')} />
  );
  const x = !forced && onClose ? closeButton(onClose) : null;
  const floatingX = x && title === undefined;

  return (
    <Dialog
      {...rest}
      open={open}
      onClose={handleMuiClose}
      disableEscapeKeyDown={forced || disableEscapeKeyDown}
      aria-labelledby={labelledByProp ?? (title !== undefined ? titleId : undefined)}
      sx={[
        // Keep a dialog's own title clear of the floating X.
        floatingX ? { '& .MuiDialogTitle-root': { pr: 6 } } : {},
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      {title !== undefined && (
        <Box
          data-rv-dialog-title
          sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 3, pt: 2, pb: 1, flexShrink: 0 }}
        >
          <Typography
            id={titleId}
            component="h2"
            sx={{ flex: 1, minWidth: 0, m: 0, fontSize: FS.title, fontWeight: 600, lineHeight: 1.4, color: 'text.primary' }}
          >
            {title}
          </Typography>
          {x}
        </Box>
      )}
      {children}
      {actions !== undefined && <DialogActions>{actions}</DialogActions>}
      {/* Last in DOM order, so a dialog's own first field keeps the first Tab
          stop and its focus order is unchanged; it paints top right. */}
      {floatingX && (
        <Box sx={{ position: 'absolute', top: 10, right: 10, zIndex: 1 }}>{x}</Box>
      )}
    </Dialog>
  );
}
