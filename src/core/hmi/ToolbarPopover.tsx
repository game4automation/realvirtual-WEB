// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useEffect, useId, useRef, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { Box, ClickAwayListener, IconButton, Popper, Tooltip, Typography } from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import { popoverContentRegistry, popoverStore } from './popover-store';
import { TOOL_PANEL_SURFACE_SX } from './tool-button-surface';
import { FS, INK_HIGH, INK_MID } from './shared-sx';
import { HOVER_MENU_ZINDEX } from './layout-constants';
import { pushWindow } from './window-stack';

/** Portal ownership follows aria-controls, so pointer and focus share the toolbar's hold zone. */
export function toolbarSurfaces(toolbar: HTMLElement | null): HTMLElement[] {
  if (!toolbar) return [];
  return [toolbar, ...Array.from(toolbar.querySelectorAll('[data-rv-toolbar-popover-trigger][aria-controls]'))
    .map(button => document.getElementById(button.getAttribute('aria-controls')!))
    .filter((panel): panel is HTMLElement => !!panel)];
}
export function toolbarContains(toolbar: HTMLElement | null, target: EventTarget | null): boolean {
  return target instanceof Node && toolbarSurfaces(toolbar).some(surface => surface.contains(target));
}

interface TriggerProps {
  ref: RefObject<HTMLButtonElement | null>;
  'aria-controls'?: string;
  'data-rv-toolbar-popover-trigger'?: string;
}

/** A second anchor for the existing popover registry, with no feature-specific content import. */
export function ToolbarPopover({ id, label, children }: {
  id?: string; label: string; children: (props: TriggerProps) => ReactNode;
}) {
  const request = useSyncExternalStore(popoverStore.subscribe, popoverStore.getSnapshot);
  const anchor = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const open = !!id && request?.id === id && request.anchor === 'toolbar';
  const Content = id ? popoverContentRegistry.get(id) : null;
  useEffect(() => {
    if (!open || !id) return;
    const close = () => {
      const restore = panel.current?.contains(document.activeElement);
      popoverStore.hide(id);
      if (restore) anchor.current?.focus();
    };
    const release = pushWindow({ id: `toolbar-popover:${id}`, kind: 'popover',
      layer: HOVER_MENU_ZINDEX, context: 'body', close });
    return () => {
      release();
      if (popoverStore.getSnapshot()?.anchor === 'toolbar') popoverStore.hide(id);
    };
  }, [open, id]);
  return <>
    {children({ ref: anchor, 'aria-controls': open ? panelId : undefined,
      'data-rv-toolbar-popover-trigger': id })}
    {/* MUI Popper defaults to role="tooltip"; the panel is a region (as in action-group), not a tooltip. */}
    {open && Content && <Popper open role="presentation" anchorEl={() => anchor.current!} placement="bottom-start"
      modifiers={[{ name: 'flip', enabled: true }, { name: 'preventOverflow', options: { padding: 8 } },
        { name: 'offset', options: { offset: [0, 4] } }]} sx={{ zIndex: HOVER_MENU_ZINDEX }}>
      <ClickAwayListener onClickAway={event => {
        if (!anchor.current?.contains(event.target as Node)) popoverStore.hide(id);
      }}>
        <Box ref={panel} id={panelId} data-ui-panel data-rv-toolbar-popover={id}
          role="region" aria-label={label}
          sx={{ ...TOOL_PANEL_SURFACE_SX, maxHeight: 'calc(100dvh - 32px)', overflowY: 'auto', p: 1 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <Typography sx={{ fontSize: FS.body, color: INK_HIGH, flex: 1 }}>{label}</Typography>
            <Tooltip title="Close"><IconButton size="small" aria-label="Close" sx={{ color: INK_MID }}
              onClick={() => { popoverStore.hide(id); anchor.current?.focus(); }}><CloseIcon /></IconButton></Tooltip>
          </Box>
          <Content />
        </Box>
      </ClickAwayListener>
    </Popper>}
  </>;
}
