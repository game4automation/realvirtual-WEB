// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Box, IconButton, Tooltip } from '@mui/material';
import { Search } from '@mui/icons-material';
import type { UISlotProps } from '../rv-ui-plugin';
import { useHoveredObject } from '../../hooks/use-hover';
import { useViewportInsets } from '../../hooks/use-viewport-insets';
import { useOverlayVisible } from '../../hooks/use-overlay-visible';
import { registerOverlayProducer, unregisterOverlayProducer } from '../overlay-visibility-store';
import { getActiveAssetVersion, subscribeActiveAsset } from '../editor/active-asset-store';
import { getEditTargetVersion, subscribeEditTarget } from './rv-edit-target';
import { getSignalLinkModeSnapshot, subscribeSignalLinkMode } from '../../plugins/signal-bind/signal-link-mode-store';
import { evaluateVisibilityRule, useActiveContexts, useUIVisible } from './ui-context-store';
import { hoverMenuFor, type HoverMenuContext } from './hover-menu-registry';
import { useCommandView, type CommandView } from './rv-command-view';
import { resolveHoverNodeType } from '../engine/rv-hover-node-type';
import { isEditableEvent } from './search-shortcut';
import { NUMERIC_SX, FS, INK_HIGH, INK_MID, FIELD_BORDER_HOVER, FLOATING_TOOL_CONTROL_SX, FLOATING_TOOL_CONTROL_HEIGHT } from './shared-sx';
import { TOOL_BUTTON_SURFACE_SX } from './tool-button-surface';
import { HOVER_MENU_GRACE_MS } from './HoverMenuLayer';
import { contextToolbarStore } from './context-toolbar-store';
import { commandRegistry } from './rv-command-registry';
import { ToolbarPopover, toolbarContains, toolbarSurfaces } from './ToolbarPopover';
import { isDialogKey, isEscapeClaimed } from './window-stack';
import { ensureSelectionCommandsRegistered } from './selection-commands';
import { CONTEXT_DWELL_MS, dwellComplete, pointInHoldZone, pointInSafeTriangle, type PointerPoint } from './context-toolbar-activation';

type ShownEntry = ReturnType<ReturnType<typeof hoverMenuFor>['applicable']>[number];
interface Context { ctx: HoverMenuContext }
interface CommandTarget { entry: ShownEntry; ctx: HoverMenuContext; args: unknown }
const sameObject = (a: HoverMenuContext | null | undefined, b: HoverMenuContext | null | undefined) =>
  !!a && !!b && a.node === b.node && a.contentNode === b.contentNode;
const GROUP = '[data-rv-context-toolbar-group]';

function ToolbarCommand({ targets, close }: { targets: { entry: ShownEntry; ctx: HoverMenuContext }[]; close: () => void }) {
  let resolved: CommandTarget[];
  try {
    resolved = targets.map(({ entry, ctx }) => ({ entry, ctx, args: entry.command.args(ctx) }));
  } catch { return null; }
  return <ToolbarCommandViews targets={resolved} close={close} />;
}

/** One hook binding per object, even when the selection grows or shrinks. */
function ToolbarCommandViews({ targets, close, index = 0, views = [] }: {
  targets: CommandTarget[]; close: () => void; index?: number; views?: CommandView[];
}) {
  const { entry, ctx, args } = targets[index];
  const view = useCommandView({ id: entry.command.id, args: () => args, viewer: ctx.viewer });
  const bound = [...views, view];
  if (index + 1 < targets.length) return <ToolbarCommandViews targets={targets} close={close} index={index + 1} views={bound} />;
  return <ToolbarCommandButton targets={targets} views={bound} close={close} />;
}

function ToolbarCommandButton({ targets, views, close }: { targets: CommandTarget[]; views: CommandView[]; close: () => void }) {
  const { entry, ctx } = targets[0];
  const view = views[0];
  let disabled = true;
  try { disabled = targets.some((target, i) => views[i].disabled || !!target.entry.disabledReason?.(target.ctx)); }
  catch { /* An unavailable presentation must not offer a partially runnable action. */ }
  // Thomas 28.11.: the bar shows only what can run right now - an impossible or inactive action is
  // hidden, with or without a reason (no greyed buttons). The bar keeps its width, see ContextToolbar.
  const hidden = disabled;
  const invoke = () => {
    if (disabled || hidden) return;
    for (const bound of views) bound.onClick();
    if (!entry.keepOpen) close();
  };
  // Bubble on window: editors and other existing shortcut owners get the first claim.
  useEffect(() => {
    if (!entry.shortcut || disabled || hidden) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey
        || isEditableEvent(event) || isDialogKey(event)
        || event.key.toLowerCase() !== entry.shortcut!.toLowerCase()) return;
      event.preventDefault();
      invoke();
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  });
  if (hidden) return null;
  const active = entry.displayState === 'active';
  // Compact buttons share the floating tool strip; detailed help stays in the tooltip.
  const label = typeof entry.shortLabel === 'function' ? entry.shortLabel(ctx) : entry.shortLabel ?? entry.label;
  const tip = entry.tooltip ?? (entry.shortcut ? `${label} (${entry.shortcut})` : label);
  return <ToolbarPopover id={entry.popoverId} label={entry.label}>{trigger => <Tooltip
    title={trigger['aria-controls'] ? '' : tip} placement="top">
    <span style={{ display: 'inline-flex', alignItems: 'center' }}><IconButton size="small" sx={FLOATING_TOOL_CONTROL_SX} color={active ? 'primary' : 'inherit'}
      {...view.dataAttrs} {...trigger} aria-label={entry.label} aria-keyshortcuts={entry.shortcut}
      aria-pressed={entry.toggle ? active : entry.displayState === 'active' ? true : undefined}
      data-state={entry.displayState} data-primary={entry.primary ? '' : undefined} onClick={invoke}>
      {entry.presentation === 'text' ? entry.textOptions?.map((option, i) => <Box component="span" key={option}
        sx={{ fontSize: FS.label, fontWeight: entry.valueLabel?.(ctx) === option ? 600 : 400,
          color: entry.valueLabel?.(ctx) === option ? INK_HIGH : INK_MID, ml: i ? 0.5 : 0 }}>
        {i > 0 ? `| ${option}` : option}
      </Box>) : entry.presentation === 'stepper-value' ? <Box component="span" aria-live="polite"
        sx={{ ...NUMERIC_SX, fontSize: FS.label, color: INK_HIGH }}>{entry.valueLabel?.(ctx)}</Box> : <entry.icon sx={{ color:
        ({ ok: 'success.main', warn: 'warning.main', error: 'error.main' } as Record<string, string>)[entry.displayState ?? ''] }} />}
      {!entry.presentation && entry.valueLabel?.(ctx) && <Box component="span" sx={{ ...NUMERIC_SX, fontSize: FS.label, color: INK_HIGH, ml: 0.5 }}>
        {entry.valueLabel(ctx)}
      </Box>}
    </IconButton>{entry.presentation === 'stepper-previous' && entry.valueLabel && <Box component="span" aria-live="polite"
      sx={{ ...NUMERIC_SX, fontSize: FS.label, color: INK_HIGH }}>{entry.valueLabel?.(ctx)}</Box>}</span>
  </Tooltip>}</ToolbarPopover>;
}

export default function ContextToolbar({ viewer }: UISlotProps) {
  const hover = useHoveredObject();
  const registry = hoverMenuFor(viewer);
  const revision = useSyncExternalStore(registry.subscribe, registry.getSnapshot);
  const pin = registry.effectiveContext();
  const selection = useSyncExternalStore(viewer.selectionManager.subscribe, viewer.selectionManager.getSnapshot);
  const hasSelection = selection.nodes.length > 0 || selection.selectedPaths.length > 0;
  const selectedContexts = useMemo(() => {
    if (!viewer.registry) return [];
    // The primary selection supplies the title/inspector target. Content ownership and
    // type resolution are the same as hover; a selected node needs no hit or raycast.
    const nodes = [...selection.nodes].reverse();
    return nodes.map(node => ({ viewer, node, contentNode: node, mesh: node,
      nodePath: viewer.registry!.getPathForNode(node) ?? '',
      nodeType: resolveHoverNodeType(viewer.registry!, node), pointer: { x: 0, y: 0 }, hitPoint: null } satisfies HoverMenuContext));
  }, [viewer, selection, revision]);
  const [invalidSelection, setInvalidSelection] = useState<typeof selection | null>(null);
  const contexts = useActiveContexts();
  const visible = useUIVisible('object-hover-menu', { hiddenIn: ['fpv', 'xr', 'kiosk'] });
  const overlays = useOverlayVisible('tooltips');
  const linkMode = useSyncExternalStore(subscribeSignalLinkMode, () => getSignalLinkModeSnapshot().active);
  const assetVersion = useSyncExternalStore(subscribeActiveAsset, getActiveAssetVersion);
  const editVersion = useSyncExternalStore(subscribeEditTarget, getEditTargetVersion);
  const documentVersion = useRef({ assetVersion, editVersion });
  // The bar hides what cannot run now, and some entries run only in Play (Jog): re-render on
  // Play/Pause and runtime attach, or a Jog hidden while paused stayed hidden after Play.
  const subscribeSimState = useCallback((fn: () => void) => {
    const off = (['simulation-pause-changed', 'runtime-attach-changed'] as const).map(event => viewer.on(event, fn));
    return () => off.forEach(dispose => dispose());
  }, [viewer]);
  useSyncExternalStore(subscribeSimState, () => `${viewer.isSimulationPaused}|${!!viewer.runtime?.isAttached}`);
  const insets = useViewportInsets();
  const allowed = visible && overlays && !linkMode;
  const [menu, setMenu] = useState<Context | null>(null);
  const wasSelected = useRef(false);
  const menuRef = useRef(menu);
  const hoverRef = useRef<HoverMenuContext | null>(null);
  hoverRef.current = hover ? { ...hover, viewer } : null;
  const surface = useRef<HTMLDivElement>(null);
  const pointer = useRef<PointerPoint>({ x: 0, y: 0 });
  const apex = useRef<PointerPoint | null>(null);
  const inside = useRef(false);
  const focused = useRef(false);
  const dismissed = useRef<HoverMenuContext | null>(null);
  const dwell = useRef<{ ctx: HoverMenuContext; startedAt: number } | null>(null);
  const dwellTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const graceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelGrace = useCallback(() => {
    if (graceTimer.current !== null) clearTimeout(graceTimer.current);
    graceTimer.current = null;
  }, []);
  const cancelDwell = useCallback(() => {
    if (dwellTimer.current !== null) clearTimeout(dwellTimer.current);
    dwellTimer.current = null; dwell.current = null;
  }, []);
  const show = useCallback((next: Context | null) => {
    menuRef.current = next; setMenu(next);
  }, []);
  const close = useCallback(() => {
    cancelDwell(); cancelGrace(); apex.current = null; inside.current = false; focused.current = false;
    show(null);
    contextToolbarStore.setActive(false);
  }, [cancelDwell, cancelGrace, show]);
  const dismissHover = useCallback(() => {
    dismissed.current = hoverRef.current ?? menuRef.current?.ctx ?? null;
    close();
  }, [close]);
  const release = useCallback(async () => {
    if (viewer.selectionManager.getSnapshot().nodes.length || viewer.selectionManager.getSnapshot().selectedPaths.length) {
      if (!commandRegistry.get('selection.clear')) {
        const { ensureEditorCommandsRegistered } = await import('./editor-command-descriptors');
        ensureEditorCommandsRegistered();
      }
      const result = await commandRegistry.execute('selection.clear', {}, { viewer, origin: 'ui' });
      if (!result.ok) return false;
    }
    dismissHover();
    return true;
  }, [viewer, dismissHover]);
  const entriesFor = useCallback((ctx: HoverMenuContext) => registry.applicable(ctx)
    .filter(entry => !entry.visibilityRule || evaluateVisibilityRule(entry.visibilityRule, contexts)), [registry, contexts]);
  const holdOrLeave = useCallback(() => {
    if (registry.effectiveContext()) { cancelGrace(); return; }
    const current = menuRef.current;
    if (!current) return;
    const rects = toolbarSurfaces(surface.current).map(el => el.getBoundingClientRect());
    if (inside.current || focused.current || sameObject(hoverRef.current, current.ctx)
      || rects.some(rect => pointInHoldZone(pointer.current, rect) || (apex.current && pointInSafeTriangle(pointer.current, apex.current, rect)))) {
      cancelGrace(); return;
    }
    if (graceTimer.current === null) graceTimer.current = setTimeout(close, HOVER_MENU_GRACE_MS);
  }, [registry, cancelGrace, close]);

  useEffect(() => {
    if (pin) { cancelDwell(); cancelGrace(); return; }
    const returningToHover = wasSelected.current && !hasSelection;
    wasSelected.current = hasSelection;
    if (hasSelection) { cancelDwell(); cancelGrace(); dismissed.current = null; show(null); return; }
    if (returningToHover) { inside.current = false; focused.current = false; apex.current = null; }
    if (!allowed) { close(); return; }
    const current = menuRef.current;
    if (current && entriesFor(current.ctx).length === 0) { close(); return; }
    const ctx = hoverRef.current;
    if (!sameObject(ctx, dismissed.current)) dismissed.current = null;
    if (ctx) pointer.current = ctx.pointer;
    if (current && !sameObject(ctx, current.ctx)) apex.current ??= { ...pointer.current };
    if (sameObject(ctx, current?.ctx)) {
      cancelDwell(); cancelGrace(); apex.current = null; return;
    }
    holdOrLeave();
    if (!ctx || sameObject(ctx, dismissed.current) || !entriesFor(ctx).length || inside.current || focused.current) {
      cancelDwell(); return;
    }
    // Pointer movement on the same object never restarts its dwell deadline.
    if (!sameObject(dwell.current?.ctx, ctx)) {
      cancelDwell(); dwell.current = { ctx, startedAt: Date.now() };
    }
    const pending = dwell.current!;
    const activate = () => {
      if (!sameObject(hoverRef.current, pending.ctx) || !dwellComplete(pending.startedAt, Date.now())) return;
      cancelDwell(); cancelGrace(); apex.current = null;
      show({ ctx: hoverRef.current! });
    };
    if (dwellTimer.current !== null) clearTimeout(dwellTimer.current);
    dwellTimer.current = setTimeout(activate, Math.max(0, CONTEXT_DWELL_MS - (Date.now() - pending.startedAt)));
  }, [pin, hover, revision, entriesFor, allowed, menu, hasSelection, close, cancelDwell, cancelGrace, holdOrLeave, show]);

  // One passive window pointer listener, only while an unpinned context is shown.
  useEffect(() => {
    if (pin || !menu || hasSelection || !allowed) return;
    const move = (event: PointerEvent) => {
      pointer.current = { x: event.clientX, y: event.clientY };
      holdOrLeave();
    };
    window.addEventListener('pointermove', move, { passive: true });
    return () => window.removeEventListener('pointermove', move);
  }, [pin, menu, hasSelection, allowed, holdOrLeave]);

  const invalidate = useCallback(() => {
    setInvalidSelection(viewer.selectionManager.getSnapshot());
    dismissHover();
  }, [viewer, dismissHover]);
  useEffect(() => {
    const off = (['model-cleared', 'model-loaded'] as const)
      .map(event => viewer.on(event, invalidate));
    const refreshStructure = () => {
      const current = viewer.selectionManager.getSnapshot();
      // Edits may change paths or available actions while the same objects remain
      // selected. Selection still owns the bar; only stale hover contexts close.
      if (!current.nodes.length && !current.selectedPaths.length) dismissHover();
      registry.changed();
    };
    off.push(viewer.on('layout-content-removed', refreshStructure), viewer.on('editor-structure-changed', refreshStructure));
    contextToolbarStore.setRelease(release);
    return () => {
      off.forEach(dispose => dispose()); cancelDwell(); cancelGrace();
      contextToolbarStore.setRelease(null); contextToolbarStore.setActive(false);
    };
  }, [viewer, registry, release, invalidate, dismissHover, cancelDwell, cancelGrace]);
  useEffect(() => {
    const previous = documentVersion.current;
    documentVersion.current = { assetVersion, editVersion };
    if (previous.assetVersion !== assetVersion || previous.editVersion !== editVersion) invalidate();
  }, [assetVersion, editVersion, invalidate]);
  useEffect(() => {
    if (pin || !menu || hasSelection) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isEditableEvent(event) || isEscapeClaimed(event)) return;
      event.preventDefault();
      const restore = focused.current;
      dismissHover();
      if (restore) {
        const canvas = viewer.renderer?.domElement;
        if (canvas) { if (!canvas.hasAttribute('tabindex')) canvas.tabIndex = 0; canvas.focus(); }
      }
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [pin, menu, hasSelection, viewer, dismissHover]);

  const displayContexts = pin ? [pin.ctx] : hasSelection
    ? invalidSelection !== selection ? selectedContexts : []
    : menu ? [menu.ctx] : [];
  const displayMenu = displayContexts.length ? { ctx: displayContexts[0], pinned: !!pin || hasSelection } : null;
  const perObjectEntries = displayContexts.map(ctx => entriesFor(ctx));
  // Shared identity is the registered entry id; each target keeps its own command and args.
  // Never offer a partial intersection when a selected path has not resolved yet.
  const entries = !pin && hasSelection && selection.selectedPaths.length > selection.nodes.length ? []
    : (perObjectEntries[0] ?? []).filter(entry => perObjectEntries.every(list => list.some(other => other.id === entry.id)));
  const present = allowed && !registry.suppressed && !!displayMenu && (hasSelection || entries.length > 0);
  useEffect(() => {
    contextToolbarStore.setActive(present);
    if (!present) return;
    registerOverlayProducer('tooltips');
    return () => { contextToolbarStore.setActive(false); unregisterOverlayProducer('tooltips'); };
  }, [present]);
  // Hidden actions change the bar's width while a context is shown (Run gives way to Stop, a point
  // becomes reachable ...). The bar never shrinks for the same object, so its left edge and the title
  // stay put while the state changes; a new object starts from its own width.
  // For selection contexts the sorted set of node identities owns that width, regardless of primary order.
  const contextKey = `${pin ? 'pin' : hasSelection ? 'selection' : 'hover'}:${displayContexts.map(ctx => ctx.node.uuid).sort().join(',')}`;
  const widthFor = useRef<{ key: string; width: number } | null>(null);
  useLayoutEffect(() => {
    const el = surface.current;
    if (!el || !displayMenu) { widthFor.current = null; return; }
    if (widthFor.current?.key !== contextKey) { el.style.minWidth = ''; widthFor.current = { key: contextKey, width: 0 }; }
    const rememberWidth = () => {
      if (widthFor.current?.key !== contextKey) return;
      const width = el.offsetWidth;
      if (width > widthFor.current.width) { widthFor.current.width = width; el.style.minWidth = `${width}px`; }
    };
    rememberWidth();
    // Command views also update independently of their parent. Observe those layout
    // changes so an action becoming available can grow the remembered width too.
    const observer = new ResizeObserver(rememberWidth);
    observer.observe(el);
    return () => observer.disconnect();
  });
  if (!present || !displayMenu) return null;
  const identities = displayContexts.map(ctx => registry.identityFor(ctx));
  const identity = displayContexts.length === 1 ? identities[0] : {
    name: `${displayContexts.length} objects`,
    kind: identities[0]?.kind && identities.every(value => value?.kind === identities[0]?.kind) ? identities[0].kind : 'Mixed',
  };
  const subject = !pin && hasSelection ? displayMenu.ctx.node : registry.anchorFor(displayMenu.ctx) ?? displayMenu.ctx.node;
  const openInInspector = () => {
    const path = viewer.registry?.getPathForNode(subject);
    if (!path) return;
    if (!pin && hasSelection) {
      viewer.emit('object-focus', { path, node: subject, openInspector: true });
      return;
    }
    ensureSelectionCommandsRegistered();
    void commandRegistry.execute('selection.select', { path }, { viewer, origin: 'ui' }).then(result => {
      if (!result.ok) return; // a refused select opens nothing (commands-mcp 2)
      viewer.emit('object-focus', { path, node: subject, openInspector: true });
    });
  };
  const name = identity?.name ?? registry.titleFor(displayMenu.ctx) ?? displayMenu.ctx.node.name;
  const groups: ShownEntry[][] = [];
  const groupOf = (entry: ShownEntry) => `${entry.id.slice(0, entry.id.indexOf(':'))}/${entry.group ?? ''}`;
  for (const entry of entries) {
    const last = groups[groups.length - 1];
    if (last && groupOf(last[0]) === groupOf(entry)) last.push(entry); else groups.push([entry]);
  }
  return <Box sx={{ position: 'fixed', bottom: 8, left: insets.left, right: insets.right, zIndex: 1300,
    display: 'flex', justifyContent: 'center', pointerEvents: 'none' }}>
    <Box data-ui-panel data-rv-context-toolbar data-pinned={displayMenu.pinned ? '' : undefined}
      ref={surface} role="toolbar" aria-orientation="horizontal" aria-label={`Object actions: ${name}`}
      onPointerEnter={() => { inside.current = true; cancelDwell(); cancelGrace(); }}
      onPointerLeave={event => { inside.current = toolbarContains(surface.current, event.relatedTarget); pointer.current = { x: event.clientX, y: event.clientY }; holdOrLeave(); }}
      onFocusCapture={() => { focused.current = true; cancelDwell(); cancelGrace(); }}
      onBlurCapture={event => {
        if (toolbarContains(surface.current, event.relatedTarget)) return;
        focused.current = false; holdOrLeave();
      }}
      onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}
      // The same floating glass and control height as ButtonPanel.
      sx={{ ...TOOL_BUTTON_SURFACE_SX, flexDirection: 'row', alignItems: 'center', maxWidth: '100%', overflowX: 'auto',
        [`& > ${GROUP}:empty`]: { display: 'none' },
        [`& > ${GROUP}:not(:empty) ~ ${GROUP}:not(:empty)`]: { borderLeft: `1px solid ${FIELD_BORDER_HOVER}`, pl: 0.25, ml: 0.25 } }}>
      <Box data-rv-context-toolbar-group sx={{ display: 'flex', alignItems: 'center', px: 0.25, flexShrink: 0 }}>
        {/* Thomas 28.11.: the title opens this object in the inspector - the same path as selecting it
            and double-clicking it on the canvas (selection.select command, then object-focus). */}
        <Tooltip title="Open in inspector" placement="top"><Box component="button" type="button"
          aria-label={`Open ${name} in inspector`} onClick={openInInspector}
          sx={{ all: 'unset', cursor: 'pointer', px: 0.5, height: FLOATING_TOOL_CONTROL_HEIGHT, boxSizing: 'border-box', display: 'flex', flexDirection: 'column', justifyContent: 'center',
            borderRadius: 1, minWidth: 0, maxWidth: 160, lineHeight: 1.2,
            '&:hover': { bgcolor: 'action.hover' }, '&:focus-visible': { outline: '2px solid', outlineColor: INK_HIGH, outlineOffset: -2 } }}>
          <Box title={name} sx={{ fontSize: FS.body, color: INK_HIGH, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{name}</Box>
          {identity?.kind && <Box sx={{ fontSize: FS.micro, color: INK_MID, whiteSpace: 'nowrap' }}>{identity.kind}</Box>}
        </Box></Tooltip>
      </Box>
      {groups.map(group => <Box key={group[0].id} role={group.some(e => e.presentation?.startsWith('stepper')) ? 'group' : undefined}
        aria-label={group.some(e => e.presentation?.startsWith('stepper')) ? 'Previous point / next point' : undefined} data-rv-context-toolbar-group sx={{ display: 'flex', alignItems: 'center', gap: TOOL_BUTTON_SURFACE_SX.gap, flexShrink: 0 }}>
        {group.map(entry => <ToolbarCommand key={entry.id} targets={displayContexts.map((ctx, i) => ({
          ctx, entry: perObjectEntries[i].find(other => other.id === entry.id)!,
        }))} close={pin || hasSelection ? () => {} : dismissHover} />)}
      </Box>)}
      {/* Fills the width the bar keeps for this object, so the magnifier stays at the right end. */}
      <Box aria-hidden sx={{ flex: 1 }} />
      <Box data-rv-context-toolbar-group sx={{ flexShrink: 0 }}>
        <Tooltip title="Search ( / )" placement="top"><IconButton size="small" sx={FLOATING_TOOL_CONTROL_SX} color="inherit" aria-label="Search"
          onClick={async () => { if (await release()) contextToolbarStore.openSearch(); }}>
          <Search />
        </IconButton></Tooltip>
      </Box>
    </Box>
  </Box>;
}
