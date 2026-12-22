// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Box, IconButton, Tooltip } from '@mui/material';
import type { UISlotProps } from '../rv-ui-plugin';
import { useHoveredObject } from '../../hooks/use-hover';
import { hoverMenuFor, type HoverMenuContext, type HoverMenuEntry } from './hover-menu-registry';
import { aiTouchSx, useCommandView } from './rv-command-view';
import { getAiTouchMs } from './button-sim-state';
import { clientToCSS, getCSSViewportSize } from './panel-anchor-store';
import { evaluateVisibilityRule, useActiveContexts, useUIVisible } from './ui-context-store';
import { useOverlayVisible } from '../../hooks/use-overlay-visible';
import { registerOverlayProducer, unregisterOverlayProducer } from '../overlay-visibility-store';
import { getSignalLinkModeSnapshot, subscribeSignalLinkMode } from '../../plugins/signal-bind/signal-link-mode-store';
import { getActiveAssetVersion, subscribeActiveAsset } from '../editor/active-asset-store';
import { getEditTargetVersion, subscribeEditTarget } from './rv-edit-target';
import { Box3, Vector3, type Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';
import { computeSubtreeAABB } from '../engine/rv-traverse-utils';
import { ACCENT_TINT, ACCENT_TINT_HOVER, NUMERIC_SX, FS, INK_HIGH, INK_MID, ICON_SIZE, FLOATING_TOOL_SURFACE_SX } from './shared-sx';
import { HOVER_MENU_ZINDEX } from './layout-constants';
import { pushWindow } from './window-stack';
import { ToolbarPopover, toolbarContains } from './ToolbarPopover';

export const HOVER_MENU_GRACE_MS = 400;
/** The pill sits this far above the pointer, so the cursor and the hover card below stay clear. */
const ABOVE_POINTER_PX = 52;
const POINTER_INSET_PX = 20;
/** Gap between an anchored pill and the top of its object's screen bounds. */
const ANCHOR_GAP_PX = 8;
/** An anchor this far above the pointer would make the way to the menu too long; use the pointer then. */
const MAX_ANCHOR_RISE_PX = 260;
const anchorBox = new Box3(), corner = new Vector3();

/** Top centre of the object's screen-space bounds in CSS pixels, or null when it is not on screen. */
function anchorPoint(viewer: RVViewer, node: Object3D, bounds?: Box3): { x: number; y: number } | null {
  const camera = viewer.camera, canvas = viewer.renderer?.domElement;
  if (!camera || !canvas) return null;
  const box = bounds ?? computeSubtreeAABB(node, anchorBox).box;
  if (box.isEmpty()) return null;
  const rect = canvas.getBoundingClientRect();
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, seen = 0;
  for (let i = 0; i < 8; i++) {
    corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).project(camera);
    if (corner.z < -1 || corner.z > 1) continue; // outside the camera's depth range
    const x = rect.left + (corner.x + 1) / 2 * rect.width, y = rect.top + (1 - corner.y) / 2 * rect.height;
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); seen++;
  }
  return seen && maxX >= rect.left && minX <= rect.left + rect.width && maxY >= rect.top && minY <= rect.top + rect.height
    ? { x: clientToCSS((minX + maxX) / 2), y: clientToCSS(minY) } : null;
}
const GROUP = '[data-rv-hover-menu-group]';
type ShownEntry = HoverMenuEntry & { label: string; displayState?: string };
interface Menu {
  ctx: HoverMenuContext;
  /** `anchored`: x is the centre and y the top edge of the attached object; else the pointer corner. */
  position: { x: number; y: number; anchored: boolean };
}

function HoverCommand({ entry, ctx, close }: { entry: ShownEntry; ctx: HoverMenuContext; close: () => void }) {
  let args: unknown;
  try { args = entry.command.args(ctx); } catch { return null; }
  return <HoverCommandView entry={entry} ctx={ctx} close={close} args={args} />;
}
function HoverCommandView({ entry, ctx, close, args }: { entry: ShownEntry; ctx: HoverMenuContext; close: () => void; args: unknown }) {
  const view = useCommandView({ id: entry.command.id, args: () => args, viewer: ctx.viewer });
  const reason = entry.disabledReason?.(ctx) ?? view.reason;
  const disabled = view.disabled || !!reason;
  // An action that cannot run now is not offered; the title carries the object's state instead.
  // A running readout (`keepOpen`, state 'active') stays, greyed, so its progress does not blink out.
  // An entry may also keep its disabled button visible to explain a recoverable state, such as Pause.
  if (disabled && !entry.showDisabled?.(ctx) && !(entry.keepOpen && entry.displayState === 'active')) return null;
  const primary = !!entry.primary && !disabled;
  return <ToolbarPopover id={entry.popoverId} label={entry.label}>{trigger => <Tooltip
    title={trigger['aria-controls'] ? '' : reason ?? entry.tooltip ?? entry.label} placement="bottom">
    <span style={{ display: 'inline-flex', alignItems: 'center' }}><IconButton size="small" disabled={disabled} {...view.dataAttrs} {...trigger}
      aria-label={entry.label} aria-description={reason ?? (view.touch ? 'Triggered by AI' : undefined)}
      data-state={entry.displayState} data-primary={entry.primary ? '' : undefined} aria-pressed={entry.toggle ? entry.displayState === 'active' : entry.displayState === 'active' ? true : undefined}
      onClick={() => { if (!disabled) { view.onClick(); if (!entry.keepOpen) close(); } }}
      // Same MUI button, padding, icon and command states as PlannerToolbarButtons.HistoryButton.
      sx={{ p: 0.75, color: disabled ? 'text.disabled' : entry.toggle && entry.displayState === 'active' ? 'primary.main' : INK_HIGH,
        ...(primary ? { bgcolor: ACCENT_TINT, '&:hover': { bgcolor: ACCENT_TINT_HOVER } } : null),
        ...(view.simPhase === 'hover' || view.simPhase === 'pressed' ? { bgcolor: 'rgba(79,195,247,0.18)' } : null),
        ...(view.touch ? aiTouchSx(view.aiTouch, getAiTouchMs()) : null) }}>
      {entry.presentation === 'text' ? entry.textOptions?.map((option, i) => <Box component="span" key={option}
        sx={{ fontSize: FS.label, fontWeight: entry.valueLabel?.(ctx) === option ? 600 : 400,
          color: entry.valueLabel?.(ctx) === option ? INK_HIGH : INK_MID, ml: i ? 0.5 : 0 }}>
        {i > 0 ? `| ${option}` : option}
      </Box>) : entry.presentation === 'stepper-value' ? <Box component="span" aria-live="polite"
        sx={{ ...NUMERIC_SX, fontSize: FS.label, color: INK_HIGH }}>{entry.valueLabel?.(ctx)}</Box> : <entry.icon sx={{ fontSize: ICON_SIZE.lg, color: disabled ? undefined :
        ({ ok: 'success.main', warn: 'warning.main', error: 'error.main', active: 'primary.main' } as Record<string, string>)[entry.displayState ?? ''] }} />}
      {!entry.presentation && entry.valueLabel?.(ctx) && <Box component="span" sx={{ ...NUMERIC_SX, fontSize: FS.label, color: INK_HIGH, ml: 0.5 }}>
        {entry.valueLabel(ctx)}
      </Box>}
    </IconButton>{entry.presentation === 'stepper-previous' && entry.valueLabel && <Box component="span" aria-live="polite"
      sx={{ ...NUMERIC_SX, fontSize: FS.label, color: INK_HIGH }}>{entry.valueLabel?.(ctx)}</Box>}</span>
  </Tooltip>}</ToolbarPopover>;
}

export default function HoverMenuLayer({ viewer }: UISlotProps) {
  const hover = useHoveredObject();
  const hoverRef = useRef(hover);
  hoverRef.current = hover;
  const registry = hoverMenuFor(viewer);
  const revision = useSyncExternalStore(registry.subscribe, registry.getSnapshot);
  const pin = registry.effectiveContext();
  const contexts = useActiveContexts();
  const visible = useUIVisible('object-hover-menu', { hiddenIn: ['fpv', 'xr', 'kiosk'] });
  const overlays = useOverlayVisible('tooltips');
  const linkMode = useSyncExternalStore(subscribeSignalLinkMode, () => getSignalLinkModeSnapshot().active);
  const assetVersion = useSyncExternalStore(subscribeActiveAsset, getActiveAssetVersion);
  const editVersion = useSyncExternalStore(subscribeEditTarget, getEditTargetVersion);
  const documentVersion = useRef({ assetVersion, editVersion });
  const [hoverMenu, setMenu] = useState<Menu | null>(null);
  const [cameraRevision, setCameraRevision] = useState(0);
  // Cache geometry bounds per menu change; camera motion only projects the
  // eight corners using shared scratch, without allocating geometry helpers.
  const pinnedAnchor = useMemo(() => {
    const node = pin && registry.anchorFor(pin.ctx);
    return node ? { node, box: computeSubtreeAABB(node, new Box3()).box } : null;
  }, [pin, registry, revision]);
  useEffect(() => {
    if (!pin) return;
    let frame: number | null = null;
    const update = () => { frame = null; setCameraRevision(value => value + 1); };
    const changed = () => { if (frame === null) frame = requestAnimationFrame(update); };
    const controls = viewer.controls;
    controls?.addEventListener('change', changed);
    window.addEventListener('resize', changed);
    return () => {
      controls?.removeEventListener('change', changed);
      window.removeEventListener('resize', changed);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [pin, viewer]);
  const menu = useMemo<Menu | null>(() => {
    if (!pin) return hoverMenu;
    const anchor = pinnedAnchor ? anchorPoint(viewer, pinnedAnchor.node, pinnedAnchor.box) : null;
    return anchor ? { ctx: pin.ctx, position: { ...anchor, anchored: true } } : null;
  }, [pin, hoverMenu, pinnedAnchor, viewer, cameraRevision]);
  const surface = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inside = useRef(false);
  const focused = useRef(false);
  const overObject = useRef(false);
  const dismissed = useRef<HoverMenuContext['node'] | null>(null);
  const cancel = useCallback(() => { if (timer.current !== null) clearTimeout(timer.current); timer.current = null; }, []);
  const close = useCallback(() => {
    cancel(); inside.current = false; focused.current = false; overObject.current = false; setMenu(null);
  }, [cancel]);
  const leave = useCallback(() => {
    if (registry.effectiveContext()) return;
    if (inside.current || focused.current || overObject.current || timer.current !== null) return;
    timer.current = setTimeout(() => { timer.current = null; setMenu(null); }, HOVER_MENU_GRACE_MS);
  }, [registry]);
  const entriesFor = useCallback((ctx: HoverMenuContext) => registry.applicable(ctx)
    .filter(e => !e.visibilityRule || evaluateVisibilityRule(e.visibilityRule, contexts)), [registry, contexts]);

  useEffect(() => {
    if (!visible || !overlays || linkMode) { overObject.current = false; close(); return; }
    if (pin) { cancel(); return; }
    if (menu && entriesFor(menu.ctx).length === 0) { close(); return; }
    if (inside.current || focused.current) { overObject.current = false; return; }
    if (hover?.node !== dismissed.current) dismissed.current = null;
    const ctx = hover && { ...hover, viewer };
    overObject.current = !!ctx && dismissed.current !== ctx.node && entriesFor(ctx).length > 0;
    if (!overObject.current || !ctx) { leave(); return; }
    cancel();
    setMenu(previous => {
      if (previous?.ctx.node === ctx.node && previous.ctx.contentNode === ctx.contentNode) return previous;
      const pointer = { x: clientToCSS(ctx.pointer.x), y: clientToCSS(ctx.pointer.y) };
      // Attached above the provider's object when it names one and it is near enough, so the
      // menu stays put while the pointer wanders over the object.
      const node = registry.anchorFor(ctx);
      const anchor = node ? anchorPoint(viewer, node) : null;
      if (anchor && pointer.y - anchor.y <= MAX_ANCHOR_RISE_PX) return { ctx, position: { ...anchor, anchored: true } };
      // Otherwise a horizontal pill above the pointer, leaving the child hover cards clear below it.
      return { ctx, position: { x: pointer.x - POINTER_INSET_PX, y: pointer.y - ABOVE_POINTER_PX, anchored: false } };
    });
  }, [pin, viewer, hover, menu, revision, entriesFor, visible, overlays, linkMode, cancel, close, leave]);

  // Closing is final for this hover, including late rebuild/document events.
  useEffect(() => {
    const clear = () => { dismissed.current = hoverRef.current?.node ?? null; overObject.current = false; close(); };
    const off = (['model-cleared', 'model-loaded', 'layout-content-removed', 'editor-structure-changed'] as const).map(event => viewer.on(event, clear));
    return () => { off.forEach(dispose => dispose()); cancel(); };
  }, [viewer, close, cancel]);
  useEffect(() => {
    const previous = documentVersion.current;
    documentVersion.current = { assetVersion, editVersion };
    if (previous.assetVersion !== assetVersion || previous.editVersion !== editVersion) {
      dismissed.current = hover?.node ?? null; overObject.current = false; close();
    }
  }, [assetVersion, editVersion, close, hover?.node]);
  const entries = menu ? entriesFor(menu.ctx) : [];
  const title = menu ? registry.titleFor(menu.ctx) : undefined;
  const present = entries.length > 0;
  const shown = !!menu && visible && overlays && !linkMode && present;
  // Escape through the shared window stack (plan-2578 W8, ui-surfaces 6: the
  // entry is released when the menu closes or the layer unmounts). The stack
  // leaves a typing field and an open MUI dialog alone and ranks the menu by
  // its paint layer; a global capture listener here took Escape from both.
  // A pinned menu stays: it closes with its pin, not with Escape.
  useEffect(() => {
    if (pin || !menu || !shown) return;
    const node = menu.ctx.node;
    return pushWindow({
      id: 'object-hover-menu', kind: 'menu', layer: HOVER_MENU_ZINDEX, context: 'shell',
      close: () => {
        dismissed.current = node;
        const restore = focused.current;
        focused.current = false; inside.current = false; overObject.current = false;
        close();
        if (restore) {
          const canvas = viewer.renderer?.domElement;
          if (canvas) { if (!canvas.hasAttribute('tabindex')) canvas.tabIndex = 0; canvas.focus(); }
        }
      },
    });
  }, [pin, menu, shown, viewer, close]);
  // Measure the rendered pill once per content change, so it is clamped by its real width.
  useLayoutEffect(() => {
    const el = surface.current;
    if (!el) { setSize(null); return; }
    const w = el.offsetWidth, h = el.offsetHeight;
    setSize(previous => previous && previous.w === w && previous.h === h ? previous : { w, h });
  }, [menu, entries.length, title]);
  useEffect(() => {
    if (!present) return;
    registerOverlayProducer('tooltips');
    return () => unregisterOverlayProducer('tooltips');
  }, [present]);
  if (!menu || !visible || !overlays || linkMode || entries.length === 0) return null;
  const viewport = getCSSViewportSize();
  const dismiss = () => { dismissed.current = menu.ctx.node; inside.current = false; focused.current = false; overObject.current = false; close(); };
  const width = size?.w ?? 8 + entries.length * 32, height = size?.h ?? 38;
  const { anchored } = menu.position;
  const x = anchored ? menu.position.x - width / 2 : menu.position.x;
  // Near the top edge the pill flips below the pointer instead of being cut off.
  const raw = anchored ? menu.position.y - height - ANCHOR_GAP_PX : menu.position.y;
  const y = raw >= 0 ? raw : anchored ? Math.max(ANCHOR_GAP_PX, raw) : raw + ABOVE_POINTER_PX + 28;
  const groupOf = (entry: ShownEntry) => `${entry.id.slice(0, entry.id.indexOf(':'))}/${entry.group ?? ''}`;
  const groups: ShownEntry[][] = [];
  for (const entry of entries) {
    const last = groups[groups.length - 1];
    if (last && groupOf(last[0]) === groupOf(entry)) last.push(entry); else groups.push([entry]);
  }
  // Object-action buttons share the view-cluster glass; tooltip cards keep their own surface.
  return <Box data-ui-panel ref={surface} role="toolbar" aria-orientation="horizontal"
    aria-label={title ? `Object actions: ${title}` : 'Object actions'} data-rv-hover-menu
    onPointerEnter={() => { inside.current = true; overObject.current = false; cancel(); }}
    onPointerLeave={event => { inside.current = toolbarContains(surface.current, event.relatedTarget); leave(); }}
    onFocusCapture={() => { focused.current = true; cancel(); }}
    onBlurCapture={event => {
      if (toolbarContains(surface.current, event.relatedTarget)) return;
      focused.current = false; leave();
    }}
    onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}
    onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}
    data-anchored={anchored ? '' : undefined}
    sx={{ ...FLOATING_TOOL_SURFACE_SX, display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 0.25, p: 0.5,
      position: 'fixed', pointerEvents: 'auto',
      // Hidden actions leave empty groups; a divider only separates groups that show something.
      [`& > ${GROUP}:empty`]: { display: 'none' },
      [`& > ${GROUP}:not(:empty) ~ ${GROUP}:not(:empty)`]: { borderLeft: 1, borderColor: 'divider', pl: 0.25, ml: 0.25 },
      left: Math.max(0, Math.min(x, viewport.w - width)),
      top: Math.max(0, Math.min(y, viewport.h - height)),
      zIndex: HOVER_MENU_ZINDEX }}>
    {title && <Box component="span" data-rv-hover-menu-group data-rv-hover-menu-title title={title}
      sx={{ px: 0.75, maxWidth: 220, fontSize: FS.label, color: INK_MID, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
      {title}
    </Box>}
    {groups.map(group => <Box key={group[0].id} role={group.some(e => e.presentation?.startsWith('stepper')) ? 'group' : undefined}
      aria-label={group.some(e => e.presentation?.startsWith('stepper')) ? 'Previous point / next point' : undefined} data-rv-hover-menu-group sx={{ display: 'flex', alignItems: 'center', gap: 0.25 }}>
      {group.map(entry => <HoverCommand key={entry.id} entry={entry} ctx={menu.ctx} close={pin ? () => {} : dismiss} />)}
    </Box>)}
  </Box>;
}
