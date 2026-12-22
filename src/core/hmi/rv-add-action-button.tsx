// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-add-action-button.tsx — the ONE "add" control of realvirtual WEB (plan-2701, R-ADD).
 *
 * Every place that adds an item to a collection looks like "Add Component":
 * an outlined button in the accent colour with a plus icon, by default centred
 * in its own full-width row. Filled (`variant="primary"`) only in an empty state.
 * Where it sits (end of the list, panel footer, empty state, menu) is the rule
 * R-ADD in DESIGN.md.
 *
 * Leaf module: MUI, the design values and the command view only, no feature
 * imports (tier-boundary 7, ui-surfaces 10).
 *
 * Signature compatible with the beta building block (label, onClick, disabled,
 * aria-label, data-testid, align); plan-2701 adds `command`, `variant`,
 * `menuOpen` and a forwarded ref onto the real `<button>`.
 */

import { forwardRef, type MouseEvent } from 'react';
import { Box, Button, Tooltip } from '@mui/material';
import { Add } from '@mui/icons-material';
import { inspectorActionButtonSx } from './rv-inspector-blocks';
import { ACCENT, ICON_SIZE } from './shared-sx';
import { useCommandView, aiTouchSx, type CommandRef } from './rv-command-view';
import { getAiTouchMs } from './button-sim-state';

export interface AddActionButtonProps {
  /** Visible text, pattern "Add <noun>", with "…" when a dialog or menu follows. */
  label: string;
  /** Opens a dialog or a menu (the dialog then runs the command). */
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  /**
   * Adds directly: the button is a view of this command (ui-surfaces 8,
   * commands-mcp 2) — enablement, refusal tooltip and data attributes come from
   * it, the click is ONE `execute(..., {origin:'ui'})`.
   */
  command?: CommandRef;
  /** `outline` (default) everywhere; `primary` (filled) only in an empty state. */
  variant?: 'outline' | 'primary';
  /** `center` (default): own full-width row, centred. `start`: inline, no row. */
  align?: 'start' | 'center';
  disabled?: boolean;
  /** Tooltip for a disabled button when no command supplies the reason. */
  disabledReason?: string;
  /** Explains what the add does; shown while no refusal reason applies (the reason wins). */
  tooltip?: string;
  /** Set = the button opens a menu: `aria-haspopup="menu"`, `aria-expanded`, active look while open. */
  menuOpen?: boolean;
  /** Semantic role of a searchable collection popup; existing menus keep their default. */
  popupRole?: 'menu' | 'listbox';
  'aria-label'?: string;
  /** Id of a visible note that describes the add, set on the `<button>`. */
  'aria-describedby'?: string;
  'data-testid'?: string;
}

/**
 * The add button of a collection: outlined, accent colour, plus icon, centred.
 *
 * @handbook add-action-button Add action button
 * @purpose Adds an item to a collection; the one look for every "Add …" in WEB (R-ADD).
 * @use At the end of a short list, in the footer of a scrolling panel, filled (`variant="primary"`) in an empty state.
 * @avoid For dialog primary actions, form confirmations or palettes of creators (R-ADD (e)); never a second, borderless add.
 */
export const AddActionButton = forwardRef<HTMLButtonElement, AddActionButtonProps>(function AddActionButton({
  label, onClick, command, variant, align, disabled, disabledReason, tooltip, menuOpen, popupRole = 'menu',
  'aria-label': ariaLabel, 'aria-describedby': describedBy, 'data-testid': testId,
}, ref) {
  // Kept compact on purpose: field renderers load at startup, so this module is in the
  // eager source graph (bundle-eager-imports ratchet); comments do not count there.
  const view = useCommandView(command ?? null);
  const refused = !!command && view.disabled;
  const reason = refused ? view.reason : disabled ? disabledReason : null;
  const tint = (menuOpen && variant !== 'primary') || view.simPhase === 'hover' || view.simPhase === 'pressed';
  const button = <Button ref={ref} size="small" variant={variant === 'primary' ? 'contained' : 'outlined'}
    disabled={disabled || refused} aria-disabled={disabled || refused || undefined} startIcon={<Add sx={{ fontSize: ICON_SIZE.sm }} />}
    onClick={command ? view.onClick : onClick} aria-label={ariaLabel} aria-describedby={describedBy} data-testid={testId} data-rv-add-action=""
    aria-haspopup={menuOpen === undefined ? undefined : popupRole} aria-expanded={menuOpen} {...view.dataAttrs}
    sx={{ ...inspectorActionButtonSx, flexShrink: 0, whiteSpace: 'nowrap',
      '&:focus-visible': { outline: `1px solid ${ACCENT}`, outlineOffset: 1 },
      ...(tint ? { bgcolor: `${ACCENT}2e` } : null),
      ...(view.touch ? aiTouchSx(view.aiTouch, getAiTouchMs()) : null) }}>{label}</Button>;
  // A disabled Button fires no events, so the tooltip sits on a wrapper. The wrapper is always
  // rendered: a reason that comes and goes must not remount the <button> (focus, LOP #832).
  const tipped = <Tooltip title={reason || tooltip || ''}><span style={{ display: 'inline-flex' }}>{button}</span></Tooltip>;
  return align === 'start' ? tipped
    : <Box className="rv-add-action-row" sx={{ display: 'flex', justifyContent: 'center', width: '100%', py: 0.5 }}>{tipped}</Box>;
});
