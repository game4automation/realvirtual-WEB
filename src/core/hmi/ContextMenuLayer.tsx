// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * ContextMenuLayer — Renders the plugin-extensible context menu.
 *
 * Uses MUI Menu with anchorReference="anchorPosition" for pixel-perfect
 * placement at the right-click / long-press position. Items are pre-filtered
 * and sorted by ContextMenuStore.open() — this component only renders.
 *
 * - No header — minimal, Blender-style
 * - Items with `shortcut` show a dimmed right-aligned key hint (e.g. F, G)
 * - Items with `danger: true` get red text (#ef5350)
 * - Items with `dividerBefore: true` get a <Divider /> above them
 * - Items with `children` render as cascading submenus (Popper-based, NOT
 *   nested MUI <Menu> — nested modal focus traps fight each other). Submenus
 *   open on hover (250 ms leave-grace), toggle on click (touch), and support
 *   ArrowRight/Enter to open, ArrowLeft/Escape to close a level.
 * - Items with `input` render as an inline text field (Enter/check submits).
 * - Click handler: call item.action(target), then store.close()
 * - MUI handles close-on-click-outside and Escape natively
 * - Hover highlight is held while the menu is open (released on close)
 */

import { isEditableEvent, sceneClaimsKey } from '../rv-editable-target';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Menu, MenuItem, MenuList, Divider, Box, Typography, Popper, Paper,
  InputBase, IconButton, Tooltip,
} from '@mui/material';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import CheckIcon from '@mui/icons-material/Check';
import SmartToyIcon from '@mui/icons-material/SmartToy';
import { useViewer } from '../../hooks/use-viewer';
import { useContextMenu } from './context-menu-store';
import type { ContextMenuTarget, ResolvedContextMenuItem } from './context-menu-store';
import { appendKeyBadge } from './key-badge-store';
import { commandRegistry, type CommandOrigin } from './rv-command-registry';

const PAPER_SX = {
  bgcolor: 'rgba(30, 30, 30, 0.95)',
  backdropFilter: 'blur(calc(12px * var(--rv-ui-blur-scale, 1)))',
  border: '1px solid rgba(255,255,255,0.1)',
  boxShadow: '0 4px 20px rgba(0,0,0,0.5)',
  minWidth: 140,
  '& .MuiList-root': {
    py: 0.5,
  },
  '& .MuiMenuItem-root': {
    fontSize: 12,
    py: 0.5,
    px: 1.5,
    minHeight: 'auto',
  },
} as const;

const SUBMENU_CLOSE_DELAY_MS = 250;

/** Dimmed right-aligned keyboard-shortcut hint (Blender style). */
function ShortcutHint({ shortcut }: { shortcut?: string }) {
  if (!shortcut) return null;
  return (
    <Typography component="span" sx={{ fontSize: 10, color: 'rgba(255,255,255,0.35)', ml: 2 }}>
      {shortcut}
    </Typography>
  );
}

interface MenuLevelProps {
  items: ResolvedContextMenuItem[];
  target: ContextMenuTarget;
  onLeafClick: (item: ResolvedContextMenuItem, target: ContextMenuTarget) => void;
  onInputSubmit: (item: ResolvedContextMenuItem, value: string, target: ContextMenuTarget) => void;
}

/** One level of menu rows — recursion happens through SubmenuRow. */
function MenuLevel({ items, target, onLeafClick, onInputSubmit }: MenuLevelProps) {
  const { contextMenu } = useViewer();
  const hovered = useRef<ResolvedContextMenuItem | null>(null);
  const focused = useRef<ResolvedContextMenuItem | null>(null);
  function updatePreview(source: typeof hovered, item: ResolvedContextMenuItem, active: boolean) {
    if (!active && source.current !== item) return;
    source.current = active ? item : null;
    const row = hovered.current ?? focused.current;
    if (row?.onPreviewEnter) contextMenu.preview(row);
    else contextMenu.endPreview();
  }
  useEffect(() => () => {
    if (hovered.current && items.includes(hovered.current)) hovered.current = null;
    if (focused.current && items.includes(focused.current)) focused.current = null;
    for (const item of items) if (item.onPreviewEnter) contextMenu.endPreview(item);
  }, [contextMenu, items]);
  return (
    <>
      {items.map((item, i) => [
        item.dividerBefore && i > 0 && (
          <Divider key={`div-${item.id}`} sx={{ my: 0.5, borderColor: 'rgba(255,255,255,0.08)' }} />
        ),
        item.children ? (
          <SubmenuRow
            key={item.id}
            item={item}
            target={target}
            onLeafClick={onLeafClick}
            onInputSubmit={onInputSubmit}
          />
        ) : item.input ? (
          <InputRow key={item.id} item={item} target={target} onInputSubmit={onInputSubmit} />
        ) : (
          <MenuItem
            key={item.id}
            onMouseEnter={() => updatePreview(hovered, item, true)}
            onMouseLeave={() => updatePreview(hovered, item, false)}
            onFocus={() => updatePreview(focused, item, true)}
            onBlur={() => updatePreview(focused, item, false)}
            onClick={() => onLeafClick(item, target)}
            sx={{
              color: item.danger ? '#ef5350' : 'text.primary',
              '&:hover': {
                bgcolor: item.danger ? 'rgba(239, 83, 80, 0.12)' : 'rgba(255,255,255,0.06)',
              },
            }}
          >
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', gap: 1 }}>
              <span>{item.resolvedLabel}</span>
              <ShortcutHint shortcut={item.shortcut} />
            </Box>
          </MenuItem>
        ),
      ])}
    </>
  );
}

/** Submenu parent row — chevron + Popper-hosted child MenuList. */
function SubmenuRow({ item, target, onLeafClick, onInputSubmit }: {
  item: ResolvedContextMenuItem;
} & Omit<MenuLevelProps, 'items'>) {
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const open = anchorEl !== null;
  const previewMenu = item.children?.some(child => child.onPreviewEnter);
  const childList = useRef<HTMLUListElement | null>(null);
  const focusOnOpen = useRef(false);
  const bindChildList = useCallback((list: HTMLUListElement | null) => {
    childList.current = list;
    if (list && focusOnOpen.current) {
      focusOnOpen.current = false;
      list.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    }
  }, []);

  const cancelClose = useCallback(() => {
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimer.current = setTimeout(() => setAnchorEl(null), SUBMENU_CLOSE_DELAY_MS);
  }, [cancelClose]);

  const openSub = useCallback((el: HTMLElement) => {
    cancelClose();
    setAnchorEl(el);
  }, [cancelClose]);

  useEffect(() => cancelClose, [cancelClose]);
  // Mouse entry can leave focus in the parent Menu. Intercept Escape before
  // its modal closes both levels, even when focus never entered the Popper.
  useEffect(() => {
    if (!anchorEl || !previewMenu) return;
    const parent = anchorEl.closest<HTMLElement>('[role="menu"]');
    const closeLevel = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isEditableEvent(e) || (e.key !== 'Escape' && e.key !== 'ArrowLeft')) return;
      e.preventDefault();
      e.stopPropagation();
      cancelClose();
      setAnchorEl(null);
      anchorEl.focus();
    };
    parent?.addEventListener('keydown', closeLevel);
    return () => parent?.removeEventListener('keydown', closeLevel);
  }, [anchorEl, previewMenu, cancelClose]);

  return (
    <>
      <MenuItem
        aria-haspopup="menu"
        aria-expanded={open}
        onMouseEnter={(e) => openSub(e.currentTarget)}
        onMouseLeave={scheduleClose}
        onClick={(e) => {
          // MUI also dispatches a click for Enter after onKeyDown.
          if (previewMenu && e.defaultPrevented) return;
          if (open) setAnchorEl(null);
          else openSub(e.currentTarget);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' || e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            if (previewMenu) {
              focusOnOpen.current = !childList.current;
              childList.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
            }
            openSub(e.currentTarget);
          }
        }}
        sx={{
          color: item.danger ? '#ef5350' : 'text.primary',
          bgcolor: open ? 'rgba(255,255,255,0.06)' : undefined,
          '&:hover': {
            bgcolor: item.danger ? 'rgba(239, 83, 80, 0.12)' : 'rgba(255,255,255,0.06)',
          },
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', gap: 1 }}>
          <span>{item.resolvedLabel}</span>
          <Box sx={{ display: 'flex', alignItems: 'center' }}>
            <ShortcutHint shortcut={item.shortcut} />
            <ChevronRightIcon sx={{ fontSize: 14, color: 'rgba(255,255,255,0.4)', mr: -0.5 }} />
          </Box>
        </Box>
      </MenuItem>
      <Popper
        open={open}
        anchorEl={anchorEl}
        placement="right-start"
        // Above the parent Menu, which sits in the modal band (theme.zIndex.modal,
        // plan-2578 z bands) — relative, so it follows the band.
        sx={{ zIndex: (theme) => theme.zIndex.modal + 1 }}
      >
        <Paper
          sx={previewMenu ? { ...PAPER_SX, maxHeight: '90vh', overflowY: 'auto' } : PAPER_SX}
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
          onKeyDown={(e) => {
            // The portaled list already handled navigation. Do not move focus
            // again in the parent MenuList when the React event bubbles.
            if (previewMenu) e.stopPropagation();
            if (e.key === 'ArrowLeft' || e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              cancelClose();
              setAnchorEl(null);
              if (previewMenu) anchorEl?.focus();
            }
          }}
        >
          <MenuList ref={bindChildList} dense disablePadding sx={{ py: 0.5 }}>
            <MenuLevel
              items={item.children ?? []}
              target={target}
              onLeafClick={onLeafClick}
              onInputSubmit={onInputSubmit}
            />
          </MenuList>
        </Paper>
      </Popper>
    </>
  );
}

const INPUT_ICONS: Record<string, typeof SmartToyIcon | undefined> = { smart_toy: SmartToyIcon };

/** Inline text-input row (e.g. "New group…"). Enter or check-button submits. */
export function InputRow({ item, target, onInputSubmit }: {
  item: ResolvedContextMenuItem;
  target: ContextMenuTarget;
  onInputSubmit: MenuLevelProps['onInputSubmit'];
}) {
  const [value, setValue] = useState(item.input?.initialValue ?? '');
  const Icon = item.icon && Object.hasOwn(INPUT_ICONS, item.icon) ? INPUT_ICONS[item.icon] : undefined;
  const submit = () => {
    const trimmed = value.trim();
    if (!trimmed) return;
    onInputSubmit(item, trimmed, target);
  };

  return (
    <Tooltip title={item.input?.description ?? ''}>
      <Box sx={{ px: 1.5, py: 0.5 }}>
        <Box data-testid="ctx-input-label" sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mb: 0.5 }}>
          {Icon && <Icon sx={{ fontSize: 14, color: 'text.primary' }} />}
          <Typography sx={{ fontSize: 12, color: 'text.primary' }}>{item.resolvedLabel}</Typography>
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
          <InputBase
            autoFocus
            value={value}
            placeholder={item.input?.placeholder ?? ''}
            onChange={(e) => setValue(e.target.value)}
            // stopPropagation is mandatory: MUI MenuList type-ahead / arrow-key
            // focus navigation would otherwise steal keystrokes from the field.
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') submit();
            }}
            sx={{
              fontSize: 12,
              color: 'text.primary',
              bgcolor: 'rgba(255,255,255,0.06)',
              border: '1px solid rgba(255,255,255,0.12)',
              borderRadius: 0.5,
              px: 0.75,
              py: 0.1,
              width: 130,
            }}
          />
          <IconButton size="small" onClick={submit} disabled={!value.trim()} sx={{ p: 0.25 }}>
            <CheckIcon sx={{ fontSize: 14, color: value.trim() ? '#66bb6a' : 'rgba(255,255,255,0.25)' }} />
          </IconButton>
        </Box>
        {item.input?.description && (
          <Typography data-testid="ctx-input-help" sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mt: 0.5 }}>
            {item.input.description}
          </Typography>
        )}
      </Box>
    </Tooltip>
  );
}

export function ContextMenuLayer() {
  const viewer = useViewer();
  const snap = useContextMenu(viewer.contextMenu);

  const closeAll = useCallback(() => {
    viewer.contextMenu.close();
    // Release hover highlight hold
    if (viewer.raycastManager) {
      viewer.raycastManager.holdHover = false;
      viewer.highlighter.clear();
    }
  }, [viewer]);

  const handleItemClick = useCallback(
    (item: ResolvedContextMenuItem, target: ContextMenuTarget, origin: CommandOrigin = 'ui') => {
      try {
        if (item.command) {
          // plan-499 F7: a command item is a VIEW — one dispatch through the
          // registry, with the right-click target as input to its args.
          const cmd = item.command;
          void commandRegistry.execute(cmd.id, cmd.args(target), {
            origin, viewer, ...(cmd.buttonKey ? { buttonKey: cmd.buttonKey } : {}),
          });
        } else {
          item.action?.(target);
        }
      } catch (e) {
        console.error(`[ContextMenu] Action '${item.id}' error:`, e);
      }
      closeAll();
    },
    [closeAll, viewer],
  );

  const handleInputSubmit = useCallback(
    (item: ResolvedContextMenuItem, value: string, target: ContextMenuTarget) => {
      try {
        item.input?.onSubmit(value, target);
      } catch (e) {
        console.error(`[ContextMenu] Input '${item.id}' error:`, e);
      }
      closeAll();
    },
    [closeAll],
  );

  // Keyboard chords: while the menu is open, an exact shortcut activates the
  // matching item of the VISIBLE level (store.descendInto replaces the level
  // when a submenu opens, so snap.items is always the active one). Capture
  // phase so MUI MenuList's type-ahead focus never sees the key; keys typed
  // into an inline InputRow are left alone.
  const { open, target } = snap;
  useEffect(() => {
    if (!open || !target) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key.length !== 1) return;
      if (isEditableEvent(e) || sceneClaimsKey(viewer, e)) return;
      const item = viewer.contextMenu.findByShortcut(e.key, e);
      if (!item) return;
      e.preventDefault();
      e.stopPropagation();
      const keyLabel = item.shortcut ?? e.key.toUpperCase();
      if (item.children?.length) {
        appendKeyBadge(keyLabel);
        viewer.contextMenu.descendInto(item.id);
      } else if (item.action || item.command) {
        appendKeyBadge(keyLabel, item.resolvedLabel);
        // The open-menu chord is a keyboard dispatch.
        handleItemClick(item, target, 'shortcut');
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, target, viewer, handleItemClick]);

  if (!snap.open || !snap.pos || !snap.target) return null;

  return (
    <Menu
      open
      onClose={closeAll}
      anchorReference="anchorPosition"
      anchorPosition={{ top: snap.pos.y, left: snap.pos.x }}
      // Submenus render in portaled Poppers outside the Menu's modal root —
      // without this the focus trap yanks focus back from submenu inputs.
      disableEnforceFocus
      slotProps={{
        paper: {
          sx: PAPER_SX,
        },
      }}
    >
      <MenuLevel
        items={snap.items}
        target={snap.target}
        onLeafClick={handleItemClick}
        onInputSubmit={handleInputSubmit}
      />
    </Menu>
  );
}
