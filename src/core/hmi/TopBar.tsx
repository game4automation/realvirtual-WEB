// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// Panel lifecycle notes: doc-ui-visibility.md (Panel ownership and restricted views).

import { readLocalStorage } from '../rv-safe-storage';

import { toggleWindow } from './register-window';
import { GROUPS_WINDOW } from './GroupsOverlay';
import { FIELD_BORDER, PANEL_SURFACE } from './shared-sx';
import { useState, useEffect, useSyncExternalStore, useRef, type ReactElement } from 'react';
import { useEditorPluginInstance, useEditorState } from '../../hooks/use-editor-plugin';
import { Typography, Box, Paper } from '@mui/material';
import { Layers, MoreHoriz, ViewInAr } from '@mui/icons-material';
import { useMobileLayout, isMobileDevice } from '../../hooks/use-mobile-layout';
import { useViewer } from '../../hooks/use-viewer';
import { useMode } from '../../hooks/use-mode';
import { HierarchyBrowser } from './rv-hierarchy-browser';
import { LazyPropertyInspector } from './LazyPropertyInspector';
import { AasDetailPanel } from '../../plugins/aas-link-plugin';
import { FLOATING_TOP_MARGIN, ACTIVITY_BAR_WIDTH } from './layout-constants';
import { useLeftWindowWidth, useRightWindowWidth } from '../../hooks/use-left-window-width';
import { useViewportInsets } from '../../hooks/use-viewport-insets';
import { useUIVisible, useWorkspaceChrome } from './ui-context-store';
import { ModeDropdown } from './ModeDropdown';
import { DocumentNavBar } from './DocumentNavBar';
import {
  useCameraSegments, useFollowSegments, HmiToggleButton,
  useFpvActive, useFpvToggle, FPV_ICON,
} from './CameraBar';
import { useOverlayVisibilityState } from '../../hooks/use-overlay-visible';
import { ensureOverlayCommandRegistered } from './overlay-command';
import {
  ActionGroupPill, ActionSegment, ActionDropdownSegment, withGroupDividers,
  type ActionDropdownItem,
} from './action-group';
import { useRenderModeSegment } from './RenderModeBar';
import { useSoundSegment } from './SoundSegment';
import { getSceneStore } from './scene/scene-store-singleton';
import { MachineControlPanel } from './MachineControlPanel';
import {
  hiddenLeftPanelSlots,
  HIERARCHY_BROWSER_GATE, ANNOTATION_PANEL_GATE, CONNECT_PANEL_GATE,
  ORDER_PANEL_GATE, MACHINE_CONTROL_PANEL_GATE,
  PROPERTY_INSPECTOR_GATE,
} from './left-panel-visibility';
import { SlotRenderer } from './HMIShell';
import { useSlot } from '../../hooks/use-slot';
import { getViewLockPolicy, subscribeViewLockPolicy } from '../rv-view-lock-policy';
import { clearSettingsAnchor } from './settings-anchor-store';
import { deferredComponent } from './deferred-component';
import { LazyPanelBoundary } from './LazyPanelBoundary';

// A deferred (not `React.lazy`) mount: see deferred-component.tsx for why a lazy retry never committed.
export const SettingsPanel = deferredComponent(() => import('./SettingsPanel').then(m => ({ default: m.SettingsPanel })));

ensureOverlayCommandRegistered();

/**
 * Bottom clearance of the view cluster below the mobile breakpoint: the docked
 * tool row (44px targets + padding) the BottomBar also clears with its 56px,
 * plus the cluster's usual 8px float gap.
 */
const MOBILE_DOCK_CLEARANCE = 56 + FLOATING_TOP_MARGIN;
/** Right clearance below the mobile breakpoint: the search button (right 12, 40 wide) + gap. */
const MOBILE_SEARCH_CLEARANCE = 12 + 40 + FLOATING_TOP_MARGIN;

export function orphanedLeftSlot(
  active: string | null,
  renderer: { settingsOpen: boolean; hierarchyOpen: boolean },
  hiddenSlots: ReadonlySet<string>,
): string | null {
  if (!active) return null;
  // The workspace hides this panel — no per-panel state can make it render.
  if (hiddenSlots.has(active)) return active;
  if (active === 'settings' && !renderer.settingsOpen) return 'settings';
  if (active === 'hierarchy' && !renderer.hierarchyOpen) return 'hierarchy';
  // plan-372 Phase 13 deleted the Scene window, so the 'scene' slot has no
  // renderer at all any more: a persisted one is ALWAYS orphaned. Reporting it
  // is what reclaims the width an older session reserved for a panel that can
  // no longer appear. The value stays in the return type so `lpm.close` — and
  // the migration of that stale state — still accept it.
  if (active === 'scene') return 'scene';
  return null;
}

interface ViewOverflowOptions {
  showVr: boolean;
  showFpv: boolean;
  vrOpen: boolean;
  onToggleVr: () => void;
}

export function useViewOverflowSegment({ showVr, showFpv, vrOpen, onToggleVr }: ViewOverflowOptions): ReactElement | null {
  // FPV's active state is needed while the menu is CLOSED, so the trigger can
  // show that FPV is engaged.
  const fpvActive = useFpvActive();
  const toggleFpv = useFpvToggle();
  const pluginRows = useSlot('view-overflow');
  const items: ActionDropdownItem[] = [];
  if (showVr) {
    items.push({
      key: 'vr',
      icon: <ViewInAr />,
      // A toggle row: the CHECK carries the state, so the label stays the name.
      label: 'VR / AR',
      kind: 'checkbox',
      active: vrOpen,
      onClick: onToggleVr,
      testId: 'overflow-vr',
    });
  }
  if (showFpv) {
    items.push({
      key: 'fpv',
      icon: FPV_ICON,
      label: 'First-Person View',
      shortcut: 'F',
      kind: 'checkbox',
      active: fpvActive,
      onClick: toggleFpv,
      testId: 'overflow-fpv',
    });
  }
  if (items.length === 0 && pluginRows.length === 0) return null;
  // The tooltip names what is behind the dots — "More view options" told nobody.
  // A plugin row contributes its entry's `label` (the slot's settings-tab field).
  const names = [
    ...pluginRows.map((e) => e.label).filter((l): l is string => !!l),
    ...items.map((i) => (i.shortcut ? `${i.label} (${i.shortcut})` : i.label)),
  ];
  return (
    <ActionDropdownSegment
      key="view-overflow"
      title={names.length > 0 ? names.join(' · ') : 'More view options'}
      menuLabel="More view options"
      icon={fpvActive ? FPV_ICON : vrOpen ? <ViewInAr /> : <MoreHoriz />}
      active={fpvActive || vrOpen}
      items={items}
      extraRows={pluginRows.length > 0 ? <SlotRenderer slot="view-overflow" /> : undefined}
      buttonProps={{ 'data-testid': 'view-overflow-trigger', 'aria-label': 'More view options' }}
    />
  );
}

/** The overflow segment in its own pill — for a host that is not the view cluster. */
export function ViewOverflowGroup(props: ViewOverflowOptions) {
  const segment = useViewOverflowSegment(props);
  if (!segment) return null;
  return <ActionGroupPill>{segment}</ActionGroupPill>;
}

export function TopBar() {
  const policy = useSyncExternalStore(subscribeViewLockPolicy, getViewLockPolicy);
  const viewer = useViewer();
  const [vrOpen, setVrOpen] = useState(false);
  const sceneStore = getSceneStore();
  // Display panel is reachable when there are groups OR overlay categories (plan-250).
  const overlayPresent = useOverlayVisibilityState().present.length > 0;

  // Primitive slices only (doc-extending-webviewer.md §6).
  const plugin = useEditorPluginInstance();
  const hierarchyOpen = useEditorState((s) => s.panelOpen);
  const settingsOpen = useEditorState((s) => s.settingsOpen);
  const previousSettingsOpen = useRef(settingsOpen);
  useEffect(() => {
    // Also handles closing while the panel chunk is still loading.
    if (previousSettingsOpen.current && !settingsOpen) clearSettingsAnchor();
    previousSettingsOpen.current = settingsOpen;
  }, [settingsOpen]);
  const inspectorWanted = useEditorState(
    (s) => s.showInspector && (s.selectedNodePath !== null || s.selectedNode !== null),
  );

  const lpm = viewer.leftPanelManager;
  const panelSnapshot = useSyncExternalStore(lpm.subscribe, lpm.getSnapshot);

  const isMobile = useMobileLayout();

  // Re-render when a model loads so the right-region Groups button appears
  // once the loaded scene exposes groups (groupCount > 0).
  const [, setModelTick] = useState(0);
  useEffect(() => {
    const handler = () => setModelTick(t => t + 1);
    viewer.on('model-loaded', handler);
    return () => { viewer.off('model-loaded', handler); };
  }, [viewer]);

  // Shift the floating mode switcher right to stay in the *visible* viewport
  // next to an open left-docked window (shared with the floating tool toolbar).
  const openWindowWidth = useLeftWindowWidth();
  const modeLeftOffset = ACTIVITY_BAR_WIDTH + (openWindowWidth > 0 ? openWindowWidth + 8 : 8);
  // A workspace locked by the DEPLOYMENT (settings.json `mode.lock`: kiosk / single-purpose
  // HMI like a customer kiosk 3D-HMI) hides the Play/Pause + Reset sim controls along with
  // the mode dropdown — there is no workspace to drive, only a fixed display. Any other lock
  // (share link, model ShareLockMode, demo viewer) keeps the sim clock and controls: only the
  // mode choice is gone (Thomas 2026-11-30, plan-2563).
  const { lockSource } = useMode();
  const showWorkspace = useWorkspaceChrome();
  const showToolbarLeading = useUIVisible('toolbar-leading-slot');
  const showPropertyInspector = useUIVisible(PROPERTY_INSPECTOR_GATE.id, PROPERTY_INSPECTOR_GATE.rule);
  const showAasDetail = useUIVisible('aas-detail-panel', { hiddenIn: ['mode:viewer'] });
  // The five gates that hide a panel owning a leftPanelManager slot. TopBar reads
  // ALL of them — including the three whose panel App.tsx renders — because it is
  // the one always-mounted component that reconciles the lpm, and a hidden panel
  // must not keep reserving its width. Ids and rules come from the shared
  // pairings so the mount site and this reconciliation cannot drift apart.
  const showHierarchyBrowser = useUIVisible(HIERARCHY_BROWSER_GATE.id, HIERARCHY_BROWSER_GATE.rule);
  const showMachineControl = useUIVisible(MACHINE_CONTROL_PANEL_GATE.id, MACHINE_CONTROL_PANEL_GATE.rule);
  const showAnnotationPanel = useUIVisible(ANNOTATION_PANEL_GATE.id, ANNOTATION_PANEL_GATE.rule);
  const showConnectPanel = useUIVisible(CONNECT_PANEL_GATE.id, CONNECT_PANEL_GATE.rule);
  const showOrderPanel = useUIVisible(ORDER_PANEL_GATE.id, ORDER_PANEL_GATE.rule);
  const hasSimControls = useSlot('toolbar-button-leading').length > 0 && lockSource !== 'deployment' && showToolbarLeading;

  // ── Bottom-right view cluster (plan-578) ──────────────────────────────
  // The segment PRODUCERS hand over flat arrays of only the segments that are
  // actually visible, and the dividers are interpolated over that list here
  // (§2.7). A producer that returns nothing therefore contributes no divider —
  // which is exactly what a `children`-walking helper could not guarantee.
  const cameraSegments = useCameraSegments();
  const followSegments = useFollowSegments();
  const renderModeSegment = useRenderModeSegment();
  // plan-2019: only while the scene carries a Sound component.
  const soundSegments = useSoundSegment();
  const overflowSegment = useViewOverflowSegment({
    showVr: !isMobile,
    showFpv: !isMobileDevice(),
    vrOpen,
    onToggleVr: () => setVrOpen(!vrOpen),
  });
  const displayPanelReachable = (viewer.groups && viewer.groups.groupCount > 0) || overlayPresent;

  const settingsOpenRef = useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;
  const hierarchyOpenRef = useRef(hierarchyOpen);
  hierarchyOpenRef.current = hierarchyOpen;
  const pluginRef = useRef(plugin);
  pluginRef.current = plugin;
  useEffect(() => {
    const active = panelSnapshot.activePanel;
    if (active !== 'settings' && settingsOpenRef.current) {
      pluginRef.current?.setSettingsOpen(false);
    }
    if (active !== 'hierarchy' && hierarchyOpenRef.current) {
      pluginRef.current?.togglePanel();
    }
    const orphan = orphanedLeftSlot(
      active,
      { settingsOpen: settingsOpenRef.current, hierarchyOpen: hierarchyOpenRef.current },
      hiddenLeftPanelSlots({
        [HIERARCHY_BROWSER_GATE.id]: showHierarchyBrowser,
        [ANNOTATION_PANEL_GATE.id]: showAnnotationPanel,
        [CONNECT_PANEL_GATE.id]: showConnectPanel,
        [ORDER_PANEL_GATE.id]: showOrderPanel,
        [MACHINE_CONTROL_PANEL_GATE.id]: showMachineControl,
      }),
    );
    if (orphan) lpm.close(orphan);
  }, [
    panelSnapshot.activePanel, lpm,
    showHierarchyBrowser, showAnnotationPanel, showConnectPanel, showOrderPanel, showMachineControl,
  ]);

  // Shift the floating camera cluster left of an open right-docked window
  // (e.g. the Layout Planner library) so it stays visible — same as the left.
  const rightWindowWidth = useRightWindowWidth();
  const camRightOffset = rightWindowWidth > 0 ? rightWindowWidth + 8 : 8;
  // Push the floating top-left cluster below the optional title bar when present.
  const topInset = useViewportInsets().top;

  return (
    <>
      {/* The top-left controls share the phone row with the compact menu. */}

      {/* Floating top-left cluster — workspace mode switcher + the sim-control
          action group (Play/Pause + Reset). Sits in the 3D viewport's top-left
          corner, just right of the activity bar's logo, and shifts right past an
          open left-docked window so it stays in the visible view. */}
      <Box
        sx={{
          position: 'fixed',
          top: topInset + FLOATING_TOP_MARGIN,
          left: { xs: 8, sm: modeLeftOffset },
          zIndex: 1200,
          display: 'flex',
          alignItems: 'center',
          gap: 0.5,
          // Phones: the cluster wraps below the mode switcher instead of running off-screen.
          flexWrap: { xs: showWorkspace ? 'wrap' : 'nowrap', sm: 'nowrap' },
          maxWidth: { xs: showWorkspace ? 'calc(100vw - 16px)' : 'calc(100vw - 64px)', sm: 'none' },
          pointerEvents: 'none',
          '& > *': { pointerEvents: 'auto' },
        }}
      >
        {/* The way back after a reference's asset was opened in this tab —
            first, so the chain reads left to right into the current mode. */}
        {showWorkspace && <DocumentNavBar viewer={viewer} />}
        {showWorkspace && <ModeDropdown />}

        {/* Sim-control action group (Play/Pause + Reset) — renders the
            toolbar-button-leading slot as its own glassy pill. */}
        {hasSimControls && (
          <ActionGroupPill sx={{ maxWidth: { xs: '100%', sm: 'none' }, overflowX: { xs: 'auto', sm: 'hidden' }, scrollbarWidth: 'none' }}>
            <SlotRenderer slot="toolbar-button-leading" />
          </ActionGroupPill>
        )}
        {/* Status pills (e.g. the Simulation / PLC state) — set slightly apart
            from the sim controls so they read as state, not as a control. */}
        {hasSimControls && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, ml: 1, '&:empty': { display: 'none' } }}>
            <SlotRenderer slot="toolbar-status" />
          </Box>
        )}
        {/* Independent actions stay beside the controls in every mode. */}
        {showWorkspace && <SlotRenderer slot="toolbar-button" />}
      </Box>


      <Box
        sx={{
          position: 'fixed',
          bottom: isMobile ? `calc(${MOBILE_DOCK_CLEARANCE}px + env(safe-area-inset-bottom, 0px))` : FLOATING_TOP_MARGIN,
          right: isMobile ? Math.max(camRightOffset, MOBILE_SEARCH_CLEARANCE) : camRightOffset,
          zIndex: 1200,
          display: { xs: showWorkspace ? 'none' : 'flex', sm: 'flex' },
          alignItems: 'center',
          gap: 0.5,
          pointerEvents: 'none',
          '& > *': { pointerEvents: 'auto' },
        }}
      >
        {/* Legacy plugin surface: a third-party pill still renders here, beside
            the strip. Built-in occasional actions use `view-overflow` instead. */}
        <SlotRenderer slot="toolbar-button-trailing" />
        <ActionGroupPill role="toolbar" aria-label="View" data-testid="view-cluster"
          sx={showWorkspace ? {} : { maxWidth: 'calc(100vw - 72px)', overflowX: 'auto', scrollbarWidth: 'none' }}>
          {withGroupDividers([
            // Sit-On's right-drag look has no touch equivalent → desktop only.
            isMobileDevice() ? [] : followSegments,
            renderModeSegment ? [renderModeSegment] : [],
            cameraSegments,
            [
              <HmiToggleButton key="hmi-toggle" />,
              ...soundSegments,
              ...(displayPanelReachable
                ? [
                    <ActionSegment
                      key="display-panel"
                      title="Toggle Display panel"
                      active={viewer.groupsOverlayOpen}
                      onClick={() => { void toggleWindow(GROUPS_WINDOW, undefined, viewer); }}
                      icon={<Layers />}
                      buttonProps={{ 'aria-pressed': !!viewer.groupsOverlayOpen }}
                    />,
                  ]
                : []),
              ...(overflowSegment ? [overflowSegment] : []),
            ],
          ])}
        </ActionGroupPill>
      </Box>

      {/* Hierarchy browser panel (disabled on mobile, hidden when settings open) */}
      {showHierarchyBrowser && !isMobile && hierarchyOpen && !settingsOpen && <HierarchyBrowser viewer={viewer} />}

      {/* Property inspector — docked: requires hierarchy open; detached: independent.
          A path-less selection (a chunk mesh, a light — plan-754 D2) mounts it too:
          the inspector renders its read-only runtime view, and for a chunk the
          "Baked geometry" section (plan-505 F7). */}
      {showPropertyInspector && !isMobile && !settingsOpen && inspectorWanted
        && (hierarchyOpen || policy.panels?.['property-inspector'] === true || readLocalStorage('rv-inspector-detached') === 'true')
        && <LazyPropertyInspector viewer={viewer} />}

      {/* Machine Control Panel */}
      {showMachineControl && <MachineControlPanel />}

      {/* AAS detail floating panel */}
      {showAasDetail && <AasDetailPanel />}

      {/* Slot-based overlay panels (Layout Planner, etc.) */}
      <SlotRenderer slot="overlay" />

      {/* VR/AR modal */}
      {vrOpen && <VRModal onClose={() => setVrOpen(false)} />}

      {/* Settings side panel (opened from the activity bar) */}
      {settingsOpen && (
        <LazyPanelBoundary label="Settings">
          <SettingsPanel
            onClose={() => { plugin?.setSettingsOpen(false); lpm.close('settings'); }}
          />
        </LazyPanelBoundary>
      )}

      {/* Scene / Models panel (opened from the activity bar). The slot condition
          lives in the host, shared with the CONNECT embed shell. */}
    </>
  );
}

/* ─── VR/AR Modal ─── */

function VRModal({ onClose }: { onClose: () => void }) {
  const vrUrl = window.location.origin + window.location.pathname;
  const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=200x200&bgcolor=121212&color=ffffff&data=${encodeURIComponent(vrUrl)}`;

  return (
    <Box
      sx={{
        position: 'fixed',
        inset: 0,
        zIndex: 9000,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        bgcolor: 'rgba(0,0,0,0.5)',
        pointerEvents: 'auto',
      }}
      onClick={onClose}
    >
      <Paper
        elevation={0}
        sx={{ bgcolor: `${PANEL_SURFACE} !important`, border: `1px solid ${FIELD_BORDER}`, boxShadow: 'none', borderRadius: 1, width: 420, maxWidth: '95vw', p: { xs: 2.5, sm: 4 }, display: 'flex', flexDirection: 'column', gap: 2.5, alignItems: 'center', maxHeight: '90dvh', overflow: 'auto' }}
        onClick={(e: React.MouseEvent) => e.stopPropagation()}
      >
        <Typography variant="h6" sx={{ fontWeight: 700, color: '#4fc3f7' }}>
          VR / AR
        </Typography>

        <Box
          component="img"
          src={qrUrl}
          alt="QR Code"
          sx={{ width: 200, height: 200, borderRadius: 1, border: '1px solid rgba(255,255,255,0.1)' }}
        />

        <Typography variant="body2" sx={{ color: 'text.secondary', textAlign: 'center', lineHeight: 1.7 }}>
          Scan this QR code with your phone or enter the URL in your <strong style={{ color: '#fff' }}>Meta Quest</strong> browser.
        </Typography>

        <Box
          sx={{
            width: '100%',
            bgcolor: 'rgba(0,0,0,0.3)',
            borderRadius: 1,
            p: 1.5,
            display: 'flex',
            alignItems: 'center',
            gap: 1,
            cursor: 'pointer',
            '&:hover': { bgcolor: 'rgba(79,195,247,0.1)' },
          }}
          onClick={() => navigator.clipboard.writeText(vrUrl)}
          title="Click to copy URL"
        >
          <Typography
            variant="body2"
            sx={{
              color: '#4fc3f7',
              fontFamily: 'monospace',
              fontSize: '0.85rem',
              flex: 1,
              textAlign: 'center',
              wordBreak: 'break-all',
              userSelect: 'all',
            }}
          >
            {vrUrl}
          </Typography>
          <Typography variant="caption" sx={{ color: 'rgba(255,255,255,0.5)', whiteSpace: 'nowrap' }}>
            COPY
          </Typography>
        </Box>

        <Box sx={{ width: '100%', borderTop: '1px solid rgba(255,255,255,0.08)', pt: 2, display: 'flex', flexDirection: 'column', gap: 1 }}>
          <Typography variant="caption" sx={{ color: 'text.secondary', textTransform: 'uppercase', letterSpacing: 1 }}>
            How to start
          </Typography>
          <StepRow n={1} text="Put on your headset and open the browser" />
          <StepRow n={2} text="Enter the URL above or scan the QR code with your phone" />
          <StepRow n={3} text="Wait for the scene to load, then tap 'Enter VR'" />
        </Box>

        <Typography variant="caption" sx={{ color: 'rgba(255,255,255,0.35)', textAlign: 'center' }}>
          WebXR requires WebGL renderer. WebGPU does not support VR/AR sessions.
        </Typography>
      </Paper>
    </Box>
  );
}

function StepRow({ n, text }: { n: number; text: string }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
      <Box sx={{
        width: 22, height: 22, borderRadius: '50%', bgcolor: 'rgba(79,195,247,0.15)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
      }}>
        <Typography variant="caption" sx={{ color: '#4fc3f7', fontWeight: 700, fontSize: 11 }}>{n}</Typography>
      </Box>
      <Typography variant="body2" sx={{ color: 'text.secondary', fontSize: 13 }}>{text}</Typography>
    </Box>
  );
}
