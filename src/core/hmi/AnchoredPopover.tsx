// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * AnchoredPopover — Generic 3D-anchored context popover layer (mounted once in App).
 *
 * Renders the active popoverStore request: projects its world anchor to screen every
 * frame (rAF, like TooltipLayer), positions a floating glass panel offset clear of the
 * anchor (so a gizmo at the point stays visible), and renders the registered content
 * component for the request id. The panel is draggable by its top grip — the user
 * displacement is kept in screen space so the panel still tracks the point during orbit.
 * Reusable for any component panel.
 */

import { useEffect, useRef, useSyncExternalStore, createElement } from 'react';
import { Box, Typography, IconButton } from '@mui/material';
import DragIndicatorIcon from '@mui/icons-material/DragIndicator';
import CloseIcon from '@mui/icons-material/Close';
import { popoverStore, popoverContentRegistry } from './popover-store';
import { projectPointToScreen } from './tooltip/tooltip-utils';
import { getUIZoom } from './visual-settings-store';
import { ANCHORED_POPOVER_ZINDEX, BOTTOM_BAR_HEIGHT, FLOATING_TOP_MARGIN, TITLE_BAR_HEIGHT } from './layout-constants';
import { useCustomBranding } from './branding-store';
import { useHmiVisible } from './hmi-visibility-store';
import { useViewer } from '../../hooks/use-viewer';
import { pushWindow } from './window-stack';
import { ACCENT, DIVIDER, FIELD_BORDER, FS, ICON_SIZE, INK_HIGH, INK_LOW, INK_MID, PANEL_SURFACE } from './shared-sx';

/** Default screen offset — far enough that the gizmo at the anchor stays fully visible. */
const DEFAULT_OFFSET = { x: 56, y: -24 };

export function AnchoredPopover() {
  const request = useSyncExternalStore(popoverStore.subscribe, popoverStore.getSnapshot);
  const req = request?.anchor === 'toolbar' ? null : request;
  const viewer = useViewer();
  const branding = useCustomBranding();
  const hmiVisible = useHmiVisible();
  const topInset = hmiVisible && branding?.titleBar ? TITLE_BAR_HEIGHT : 0;
  const ref = useRef<HTMLDivElement>(null);
  const rafRef = useRef(0);
  /** User drag displacement in client px (kept in a ref → no per-frame re-render). */
  const dragRef = useRef({ x: 0, y: 0 });

  // Escape dismisses the active popover — through the shared window stack
  // (plan-2578 W8): a popover closes before any window under it.
  useEffect(() => {
    if (!req) return;
    // Its Escape rank is its paint layer (W8): below the floating band, so a
    // floating window painted over it closes first.
    return pushWindow({ id: `popover:${req.id}`, kind: 'popover', layer: ANCHORED_POPOVER_ZINDEX, context: 'shell', close: () => popoverStore.hide(req.id) });
  }, [req]);

  // Follow the world anchor each frame (+ user drag displacement).
  useEffect(() => {
    if (!req) return;
    dragRef.current = { x: 0, y: 0 }; // new popover starts attached
    let mounted = true;
    const ox = req.offset?.x ?? DEFAULT_OFFSET.x;
    const oy = req.offset?.y ?? DEFAULT_OFFSET.y;
    const topCluster = document.querySelector('[aria-label="Switch workspace mode"]')
      ?.closest('[data-ui-panel]')?.parentElement;
    let topClusterBottom = 0;
    const measureTop = () => { topClusterBottom = topCluster?.getBoundingClientRect().bottom ?? 0; };
    measureTop();
    // Chrome can wrap after a resize. Cache its client-pixel edge outside the
    // animation loop, then convert it with the current zoom alongside the anchor.
    const chromeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measureTop);
    if (topCluster) chromeObserver?.observe(topCluster);
    window.addEventListener('resize', measureTop);
    const tick = () => {
      if (!mounted) return;
      const el = ref.current;
      if (el) {
        const s = projectPointToScreen(req.getWorld(), viewer.camera, viewer.renderer);
        if (s.visible) {
          const zoom = getUIZoom() || 1;
          const margin = FLOATING_TOP_MARGIN;
          const vw = window.innerWidth / zoom;
          const vh = window.innerHeight / zoom;
          const w = el.offsetWidth;
          const h = el.offsetHeight;
          const minTop = Math.max(topInset + margin,
            topClusterBottom / zoom) + margin;
          let left = (s.x + ox + dragRef.current.x) / zoom;
          let top = (s.y + oy + dragRef.current.y) / zoom;
          // Clamp into the viewport so the whole panel stays visible (never clipped
          // off-screen); if it is larger than the viewport, pin to the top-left margin.
          // Reserve the chrome in CSS pixels too: the top cluster/title bar and
          // bottom search bar must remain clear at every UI zoom and drag offset.
          if (w > 0) left = Math.min(Math.max(margin, left), Math.max(margin, vw - w - margin));
          if (h > 0) top = Math.min(Math.max(minTop, top), Math.max(minTop, vh - BOTTOM_BAR_HEIGHT - h - margin));
          el.style.left = left + 'px';
          el.style.top = top + 'px';
          el.style.visibility = 'visible';
        } else {
          el.style.visibility = 'hidden';
        }
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      mounted = false; cancelAnimationFrame(rafRef.current);
      chromeObserver?.disconnect(); window.removeEventListener('resize', measureTop);
    };
  }, [req, viewer, topInset]);

  if (!req) return null;
  const Content = popoverContentRegistry.get(req.id);
  if (!Content) return null;

  const onGripDown = (e: React.PointerEvent) => {
    e.preventDefault(); e.stopPropagation();
    const startX = e.clientX, startY = e.clientY;
    const base = { ...dragRef.current };
    const move = (ev: PointerEvent) => { dragRef.current = { x: base.x + (ev.clientX - startX), y: base.y + (ev.clientY - startY) }; };
    const up = () => { window.removeEventListener('pointermove', move, true); window.removeEventListener('pointerup', up, true); };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
  };

  return (
    <Box
      ref={ref}
      data-rv-popover=""
      onPointerDown={(e) => e.stopPropagation()}
      sx={{
        position: 'fixed', left: 0, top: 0, visibility: 'hidden',
        pointerEvents: 'auto', zIndex: ANCHORED_POPOVER_ZINDEX,
        // The default is the theme's floating glass (also used by error/alarm
        // tiles); value-heavy compact windows use the FloatingPanel surface.
        bgcolor: popoverContentRegistry.getSurface(req.id) === 'panel' ? PANEL_SURFACE : 'background.paper',
        backdropFilter: 'blur(calc(16px * var(--rv-ui-blur-scale, 1)))',
        border: 1, borderColor: FIELD_BORDER, borderRadius: 1,
        // The popover floats outside the app's font cascade — without this,
        // plain (non-Typography) content falls back to the browser serif.
        fontFamily: (t) => t.typography.fontFamily,
        willChange: 'left, top',
      }}
    >
      {/* Drag titlebar — shows the title + close when the request provides one
          (compact window), else just the drag grip. */}
      <Box
        onPointerDown={onGripDown}
        sx={{
          display: 'flex', alignItems: 'center', gap: 0.5,
          px: req.title ? 1 : 0, minHeight: req.title ? 22 : 16, cursor: 'move',
          color: INK_LOW,
          borderBottom: 1, borderColor: DIVIDER,
          borderRadius: '4px 4px 0 0', '&:hover': { color: INK_MID },
        }}
      >
        {req.title ? (
          <>
            <DragIndicatorIcon sx={{ fontSize: ICON_SIZE.sm, transform: 'rotate(90deg)', flexShrink: 0 }} />
            {/* width 0 + flex 1: the title fills the bar but never sets the window's width —
                a long title used to stretch a fit-content popover across the screen. */}
            <Typography title={req.titleHint ?? req.title} sx={{ fontSize: FS.label, fontWeight: 700, color: ACCENT, flex: 1, width: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {req.title}
            </Typography>
            <IconButton
              size="small"
              aria-label="Close"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => popoverStore.hide(req.id)}
              sx={{ p: 0.25, color: INK_MID, '&:hover': { color: INK_HIGH } }}
            >
              <CloseIcon sx={{ fontSize: ICON_SIZE.sm }} />
            </IconButton>
          </>
        ) : (
          <Box sx={{ flex: 1, display: 'flex', justifyContent: 'center' }}>
            <DragIndicatorIcon sx={{ fontSize: ICON_SIZE.sm, transform: 'rotate(90deg)' }} />
          </Box>
        )}
      </Box>
      <Box sx={{ px: 1.25, py: 1 }}>{createElement(Content)}</Box>
    </Box>
  );
}
