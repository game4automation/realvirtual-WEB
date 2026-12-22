// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// Architecture notes: doc-ui-visibility.md (Eager module reference).

import { lazy, useRef, useState, useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { Box, Paper, IconButton, Tooltip, Divider, Menu, MenuItem, ListItemIcon, ListItemText, Badge, Fade } from '@mui/material';
import { Add, HomeOutlined, FolderOpen, AccountTree, PushPin, Settings, ViewInAr, Memory, MoreVert, HelpOutline, ReportProblemOutlined, BugReportOutlined } from '@mui/icons-material';
import { isReleased } from '../rv-release-gate';
import { useMode } from '../../hooks/use-mode';
import { setRecentDocumentsOpen, toggleRecentDocumentsOpen } from './projects/projects-dashboard-store';
import { useLongPress } from '../../hooks/use-long-press';
import { useMcpBridge } from '../../hooks/use-mcp-bridge';
import { setAgentActivityAnchor } from './AgentActivityRow';
import { useAiActivity } from './ai-activity-store';
import { probeConnectReachable } from './ai-consent-store';
import { getAiEntryHandler, useAiEntryBusy, useAiEntryHasWindow, useAiEntryOpen } from './ai-entry-store';
import { AiBridgeDownloadDialog } from './AiBridgeGate';
import { requestSettingsTab } from './settings-tab-store';
import { useViewer } from '../../hooks/use-viewer';
import { useSlot } from '../../hooks/use-slot';
import { useEditorPluginInstance, useEditorState } from '../../hooks/use-editor-plugin';
import { useMobileLayout } from '../../hooks/use-mobile-layout';
import {
  ACTIVITY_BAR_WIDTH, LEFT_PANEL_ZINDEX,
  SCENE_PANEL_WIDTH,
} from './layout-constants';
import { isSettingsLocked } from './rv-app-config';
import { RV_SERVE_INFO } from '../rv-serve-info';
import { DevToolbarButton } from './DevToolbarButton';
import { getSceneStore } from './scene/scene-store-singleton';
import { getProjectStore } from '../project/project-store';
import {
  getProjectsDashboardSnapshot,
  subscribeProjectsDashboard,
} from './projects/projects-dashboard-store';
import { useActiveContexts, evaluateVisibilityRule, useUIVisible, useWorkspaceChrome } from './ui-context-store';
import {
  HELP_UI_ELEMENT_ID, HELP_VISIBILITY_RULE, helpAriaLabel, helpTooltip,
  openCurrentHelp, useHelpTopic,
} from './help-context';
import { LogoBadge } from './ButtonPanel';
import {
  isStartEntryEnabled, useWelcomeModalOpen,
} from './welcome-modal-store';
import { MultiuserButton } from './MultiuserButton';
import { DirtyDot } from './rv-dirty-dot';
import { useProblems, useProblemsPanelOpen } from './ProblemsPanel';
import type { WebXRPluginAPI } from '../types/plugin-types';
import { useUnreadDiagnostics } from '../diagnostics/rv-diagnostics-unread';
import { LazyPanelBoundary } from './LazyPanelBoundary';
import { requestWindow, toggleWindow } from './register-window';
import { ACTIVITY_BAR_EDGE, ACTIVITY_BAR_GAP, ACTIVITY_BAR_SURFACE_SX } from './activity-bar-surface';

const DiagnosticsDialog = lazy(() => import('./DiagnosticsDialog').then(m => ({ default: m.DiagnosticsDialog })));

/** Stand-in subscribe for the boot window in which there is no scene store. */
const NO_STORE_SUBSCRIBE = () => () => {};

/**
 * What the unsaved mark means, in the two cases that differ for the user.
 *
 * A transient workspace — a shared link, an Example — persists nothing at all
 * by design, so "unsaved" there is not a chore to get around to but a warning:
 * the work exists only in this tab. Saying so is the difference between the
 * user copying it somewhere and losing it to a reload.
 */
export function unsavedTitle(transient: boolean): string {
  return transient
    ? 'Unsaved — this scene is not stored anywhere yet; reloading discards it'
    : 'Unsaved changes';
}

/** Tooltip of the Projects entry: which project, plus the unsaved state. */
export function projectsEntryTitle(
  projectName: string | null,
  dirty: boolean,
  transient: boolean,
): string {
  const base = projectName ? `Projects — ${projectName}` : 'Projects';
  return dirty ? `${base} · ${unsavedTitle(transient)}` : base;
}

/**
 * The Projects button's tooltip: the entry title plus the way to the recents
 * flyout (right-click / long-press, or the shortcut) — hover opens nothing, so
 * the tooltip is where the gesture is learned (ui-surfaces W6, plan-2578).
 * Under a kiosk lock the flyout is unreachable and is not advertised.
 */
export function projectsEntryTooltip(entryTitle: string, recentLocked: boolean): string {
  return recentLocked ? entryTitle : `${entryTitle} · Right-click for recent projects (Ctrl+Shift+F)`;
}

/**
 * Tooltip of the AI Bridge entry — the icon's accent says "connected", the
 * tooltip says to what. While a tool call is running the label rides along, so
 * the button alone answers "is something driving my scene right now?" even when
 * the AiActivityOverlay pill is off-screen or covered. `connected` means READY
 * (first status frame, plan-541); an open CONNECT approval prompt is named.
 */
export function aiBridgeTitle(
  mcp: { connected: boolean; enabled: boolean; aiEnabled?: boolean; toolCount: number; failure?: string },
  activity: string | null,
): string {
  // plan-668: the entry names AI CONTROL; the CONNECT channel may be up while it is off.
  const ai = mcp.aiEnabled ?? mcp.enabled;
  if (!ai) return 'AI control — off';
  if (!mcp.connected) {
    return mcp.failure === 'pairing-pending'
      ? 'AI control — waiting for approval in the CONNECT tray'
      : 'AI control — connecting…';
  }
  const base = `AI control — on (${mcp.toolCount} tools)`;
  return activity ? `${base} · ${activity}` : base;
}

/** plan-668: the AI entry is accented only while AI control is on AND the channel is connected. */
export function aiControlActive(mcp: { connected: boolean; enabled: boolean; aiEnabled?: boolean }): boolean {
  return mcp.connected && (mcp.aiEnabled ?? mcp.enabled);
}

/** Pulsing dot on the AI entry while a run is busy; static under reduced motion. */
const AI_BUSY_BADGE_SX = {
  '& .MuiBadge-badge': {
    animation: 'rv-ai-busy-pulse 1.4s ease-in-out infinite',
    '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
  },
  '@keyframes rv-ai-busy-pulse': { '0%, 100%': { opacity: 1 }, '50%': { opacity: 0.35 } },
} as const;

/**
 * One icon button in the activity bar.
 *
 * A window toggle shows its state (ui-surfaces W7, plan-2578): `aria-pressed`
 * says whether the window it toggles is OPEN — nothing else. It follows
 * `pressed`, which defaults to `active` because for most entries the accent
 * colour means exactly that. An entry whose accent also carries a status (the
 * AI entry: "AI control connected") passes `pressed` separately, so a connected
 * but closed window is announced as not pressed. An entry that starts something
 * instead of opening a window (Start AR, a dialog) passes `toggle={false}` and
 * carries no pressed state. `buttonProps` reaches the IconButton (context menu,
 * long-press).
 */
function ActivityButton({
  title, active, pressed, onClick, placement, children, toggle = true, buttonProps,
}: {
  title: string;
  /** Accent colour. */
  active: boolean;
  /** Window open state for `aria-pressed`; defaults to `active`. */
  pressed?: boolean;
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  placement: 'right' | 'top';
  children: ReactNode;
  toggle?: boolean;
  buttonProps?: Record<string, unknown>;
}) {
  return (
    <Tooltip title={title} placement={placement}>
      <IconButton size="medium" color={active ? 'primary' : 'inherit'} onClick={onClick}
        aria-pressed={toggle ? (pressed ?? active) : undefined} {...buttonProps}>
        {children}
      </IconButton>
    </Tooltip>
  );
}

/**
 * Context-sensitive help (plan-370) — the bottom-most entry.
 *
 * Opens the documentation page matching the current state in a new tab. Never
 * disabled and never a dead end: without a derivable context it opens the
 * documentation root. `active` is permanently false — this button does not open
 * a state inside the viewer, it leaves it.
 *
 * The accessible name carries the target AND the tab change, because
 * `target="_blank"` is not reliably announced by screen readers. The tooltip is
 * an addition to that name, never its only carrier.
 */
function HelpButton({ placement }: { placement: 'right' | 'top' }) {
  const viewer = useViewer();
  const topic = useHelpTopic();
  return (
    <Tooltip title={helpTooltip(topic)} placement={placement}>
      <IconButton
        size="medium"
        color="inherit"
        aria-label={helpAriaLabel(topic)}
        onClick={() => openCurrentHelp(viewer)}
      >
        <HelpOutline />
      </IconButton>
    </Tooltip>
  );
}

/**
 * Problems entry — present only while there is something to report, like the
 * panel it toggles. The red count is the one number on the rail: it answers
 * "is anything wrong with this document?" even while the panel is closed.
 */
function ProblemsButton({ placement }: { placement: 'right' | 'top' }) {
  const viewer = useViewer();
  const visible = useUIVisible('problems-panel');
  const problems = useProblems();
  const open = useProblemsPanelOpen();
  if (!visible || problems.length === 0) return null;
  const n = problems.length;
  const title = `${open ? 'Hide' : 'Show'} problems (${n})`;
  return (
    <Tooltip title={title} placement={placement}>
      <IconButton
        size="medium"
        color={open ? 'primary' : 'inherit'}
        aria-label={title}
        aria-pressed={open}
        data-testid="activity-problems"
        onClick={() => { void toggleWindow('problems', undefined, viewer); }}
      >
        <Badge
          badgeContent={n}
          max={99}
          color="error"
          sx={{
            '& .MuiBadge-badge': {
              fontSize: 10, fontWeight: 600, height: 15, minWidth: 15, px: 0.4,
              top: 2, right: 1,
              // Ring in the rail colour so the badge reads as cut out of the icon.
              boxShadow: '0 0 0 1.5px rgba(38,38,38,0.95)',
              fontVariantNumeric: 'tabular-nums',
            },
          }}
        >
          <ReportProblemOutlined />
        </Badge>
      </IconButton>
    </Tooltip>
  );
}

/** Mobile "⋮" menu row for the Problems panel; absent while the list is empty. */
function ProblemsMenuItem({ onClick }: { onClick: () => void }) {
  const visible = useUIVisible('problems-panel');
  const n = useProblems().length;
  const open = useProblemsPanelOpen();
  if (!visible || n === 0) return null;
  return (
    <MenuItem onClick={onClick} sx={{ fontSize: 13 }}>
      <ListItemIcon><ReportProblemOutlined fontSize="small" /></ListItemIcon>
      <ListItemText>{`${open ? 'Hide' : 'Show'} problems (${n})`}</ListItemText>
    </MenuItem>
  );
}

export type ActivityBarEntryId =
  | 'new-draft'
  | 'about'
  | 'start'
  | 'problems'
  | 'models'
  | 'hierarchy'
  | 'annotations'
  | 'settings'
  | 'multiuser'
  | 'ai-bridge'
  | 'ar'
  | 'help'
  | 'report-problem'
  | `plugin:${string}`;

interface ActivityBarProps {
  /** Optional local allowlist used by constrained shells such as CONNECT embed. */
  entryAllowlist?: readonly ActivityBarEntryId[];
}

export function ActivityBar({ entryAllowlist }: ActivityBarProps = {}) {
  const viewer = useViewer();
  const plugin = useEditorPluginInstance();
  const editorState = {
    panelOpen: useEditorState((s) => s.panelOpen),
    settingsOpen: useEditorState((s) => s.settingsOpen),
  };
  const isMobile = useMobileLayout();
  const showWorkspace = useWorkspaceChrome();
  const lpm = viewer.leftPanelManager;
  const panelSnapshot = useSyncExternalStore(lpm.subscribe, lpm.getSnapshot);
  const sceneStore = getSceneStore();
  // Projects dashboard state + the open project drive the entry's title, its
  // active state and the ambient writable-project dot (§3.5).
  const dashboardSnapshot = useSyncExternalStore(subscribeProjectsDashboard, getProjectsDashboardSnapshot);
  const projectStore = getProjectStore();
  const projectSnapshot = useSyncExternalStore(projectStore.subscribe, projectStore.getSnapshot);
  // Unsaved work on the Projects icon — the same amber mark the asset card and
  // the breadcrumb use, so one glance at the rail answers "did I leave
  // something unsaved?" without opening the dashboard. Selects two primitives
  // rather than the snapshot object: the store does cache the snapshot, but a
  // component that re-renders on every scene notification would repaint the
  // whole rail for an undo label it does not show.
  //
  // Partial scene stores are valid during boot and in constrained shells.
  const sceneSubscribe = typeof sceneStore?.subscribe === 'function'
    ? sceneStore.subscribe
    : NO_STORE_SUBSCRIBE;
  const sceneDirty = useSyncExternalStore(
    sceneSubscribe,
    () => sceneStore?.getSnapshot?.()?.dirty === true,
  );
  const sceneTransient = useSyncExternalStore(
    sceneSubscribe,
    () => sceneStore?.getSnapshot?.()?.transient === true,
  );
  const placement = isMobile ? 'top' as const : 'right' as const;
  // The Start entry is the Welcome window's toggle (W2/W7): pressed while open.
  // Every window toggle of the bar is a view of `ui.panel.toggle` (plan-2578
  // P4, commands-mcp 2) and has no direct path of its own: a window whose opener
  // is not registered answers with a refusal and nothing changes.
  const welcomeOpen = useWelcomeModalOpen();
  const toggleWelcome = () => { void toggleWindow('welcome', undefined, viewer); };
  // Mobile: anchor for the top-right "⋮" window-opener menu.
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [reportOpen, setReportOpen] = useState(false);
  const unreadDiagnostics = useUnreadDiagnostics();
  const reportVisible = useUIVisible('report-problem', {});
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get('report-problem') !== '1') return;
    setReportOpen(true);
    url.searchParams.delete('report-problem');
    window.history.replaceState(window.history.state, '', url.href);
  }, []);
  const isEntryAllowed = (entry: ActivityBarEntryId) =>
    !entryAllowlist || entryAllowlist.includes(entry);
  const showReportProblem = isEntryAllowed('report-problem') && reportVisible;
  const reportIcon = (
    <Badge variant="dot" color="warning" invisible={!unreadDiagnostics}
      data-testid="report-problem-badge" aria-label={unreadDiagnostics ? 'New diagnostic errors' : undefined}>
      <BugReportOutlined />
    </Badge>
  );
  const reportDialog = reportOpen && (
    <LazyPanelBoundary label="Report a problem">
      <DiagnosticsDialog open mode="send" onClose={() => setReportOpen(false)} />
    </LazyPanelBoundary>
  );

  // Help is offered by default; kiosk deployments (and any `ui.visibilityOverrides`
  // that redefines the rule) can take it away. The F1 route reads the SAME rule.
  const helpVisible = useUIVisible(HELP_UI_ELEMENT_ID, HELP_VISIBILITY_RULE);
  const showHelp = isEntryAllowed('help') && helpVisible;

  // plan-387: the bar itself stays in the Viewer workspace — it carries the
  // logo/About, Settings and Help, which the viewer keeps. Everything that opens
  // an authoring or engineering surface is gated away here (F4). Plugin-
  // contributed buttons carry their own rules (see the slot filter below).
  const showProjectsEntry = useUIVisible('activity-projects', { hiddenIn: ['mode:viewer'] });
  const showHierarchyEntry = useUIVisible('activity-hierarchy', { hiddenIn: ['mode:viewer'] });
  const showConnectEntry = useUIVisible('connect-panel', { hiddenIn: ['mode:viewer'] });
  const showAnnotationsEntry = useUIVisible('activity-annotations', { hiddenIn: ['mode:viewer'] });
  const showMultiuserEntry = useUIVisible('activity-multiuser', { hiddenIn: ['mode:viewer'] });
  const showAiBridgeEntry = useUIVisible('activity-ai-bridge', { hiddenIn: ['mode:viewer'] });

  /**
   * One gate per entry, combining the shell allowlist (CONNECT embed) with the
   * context rules above. Entries with no rule default to visible, so 'about',
   * 'settings', 'ar', 'help' and plugin entries pass through untouched.
   * Every call site below uses this instead of `isEntryAllowed` so the desktop
   * bar and the mobile "⋮" menu can never drift apart.
   */
  const modeGated: Partial<Record<ActivityBarEntryId, boolean>> = {
    'new-draft': showProjectsEntry && isReleased('documents.newDraft'),
    start: isStartEntryEnabled(),
    models: showProjectsEntry,
    hierarchy: showHierarchyEntry,
    annotations: showAnnotationsEntry,
    multiuser: showMultiuserEntry,
    'ai-bridge': showAiBridgeEntry,
  };
  const isEntryShown = (entry: ActivityBarEntryId) =>
    isEntryAllowed(entry) && (modeGated[entry] ?? true);

  // Plugin-contributed window-opener buttons (Connect, Order Manager, …).
  const contexts = useActiveContexts();
  const slotEntries = useSlot('activity-bar').filter(
    (e) => isEntryAllowed(`plugin:${e.pluginId ?? 'unknown'}`)
      && (e.pluginId !== 'connect' || showConnectEntry)
      && (!e.visibilityRule || evaluateVisibilityRule(e.visibilityRule, contexts, e.pluginId === 'connect' ? 'connect-panel' : undefined)),
  );
  // `placement: 'bottom'` entries render in the lower group (after the spacer),
  // all others in the upper plugin group — each entry exactly once.
  const renderSlot = (entry: typeof slotEntries[number], i: number) => {
    const Comp = entry.component;
    return <Comp key={entry.slotKey ?? `act-${i}`} viewer={viewer} />;
  };
  const pluginButtons = slotEntries.filter((e) => e.placement !== 'bottom').map(renderSlot);
  const pluginBottomButtons = slotEntries.filter((e) => e.placement === 'bottom').map(renderSlot);

  // ── Core left-window button handlers (single source of truth = lpm/plugin) ──
  // plan-372 §3.5: the entry point is the Projects dashboard, not the docked
  // "scene" left panel. The dashboard owns its own open state (it is a
  // full-screen overlay with no width to negotiate), so this no longer goes
  // through the LeftPanelManager.
  const { locked: recentModeLocked } = useMode();
  const toggleScene = () => { void toggleWindow('projects', undefined, viewer); };
  // Count long-press, native contextmenu and the synthetic click only once.
  const recentGesture = useRef(false);
  const toggleRecentFromGesture = () => {
    if (recentModeLocked) return;
    recentGesture.current = true;
    setMenuAnchor(null);
    toggleRecentDocumentsOpen();
  };
  const recentLongPress = useLongPress({ onLongPress: toggleRecentFromGesture });
  const projectsButtonProps = {
    onPointerDown: (e: React.PointerEvent) => { recentGesture.current = false; recentLongPress.onPointerDown(e); },
    onPointerMove: recentLongPress.onPointerMove,
    onPointerUp: recentLongPress.onPointerUp,
    onPointerLeave: recentLongPress.onPointerLeave,
    onPointerCancel: recentLongPress.onPointerCancel,
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      if (recentGesture.current) return;
      recentLongPress.cancel();
      toggleRecentFromGesture();
    },
  };
  const projectsEntryName = projectsEntryTitle(projectSnapshot.project?.name ?? null, sceneDirty, sceneTransient);
  /** Left click: the dashboard toggles as before — never the recents flyout. */
  const onProjectsClick = (e: React.MouseEvent) => {
    if (recentGesture.current) {
      recentGesture.current = false;
      // The synthetic click that ends a touch long-press (detail 1); a keyboard
      // activation (detail 0) is never swallowed.
      if (e.detail !== 0) return;
    }
    // An open recents flyout closes either way (Thomas 2026-12-01).
    setRecentDocumentsOpen(false);
    toggleScene();
  };
  const toggleHierarchy = () => { void toggleWindow('hierarchy', undefined, viewer); };
  const toggleAnnotations = () => { void toggleWindow('annotations', undefined, viewer); };
  const toggleSettings = () => { void toggleWindow('settings', undefined, viewer); };

  // Keep the AI entry available even when the bridge is disconnected.
  const mcp = useMcpBridge();
  const aiEntryOpen = useAiEntryOpen();
  const aiEntryHasWindow = useAiEntryHasWindow();
  const aiEntryBusy = useAiEntryBusy();
  const aiActivity = useAiActivity();
  const [aiProbe, setAiProbe] = useState<'idle' | 'probing' | 'unreachable'>('idle');
  const openAiSettings = () => {
    if (!editorState.settingsOpen) {
      void requestWindow('open', 'settings', undefined, viewer);
    }
    requestSettingsTab(5); // AI tab
  };
  // Three states, decided at click time so nothing polls localhost in the
  // background: a live bridge goes straight through, otherwise `/health` decides
  // between the AI panel and the download dead end.
  const openAiEntry = async () => {
    const handler = getAiEntryHandler();
    if (handler) {
      try {
        if (await handler('toggle')) return;
      } catch {
        // A private handler must never break the established Settings/download route.
      }
    }
    if (aiProbe === 'probing') return;
    if (mcp.connected) { openAiSettings(); return; }
    setAiProbe('probing');
    const reachable = await probeConnectReachable();
    setAiProbe(reachable ? 'idle' : 'unreachable');
    if (reachable) openAiSettings();
  };

  // Hierarchy is desktop-only (no usable tree on phones).
  const hasCoreTopEntries = isEntryShown('start') || isEntryShown('annotations')
    || (isEntryShown('models') && !!sceneStore)
    || (isEntryShown('hierarchy') && !!plugin && !isMobile);
  const newDraft = () => import('./document-commands').then(m => m.startNewDraft(viewer));
  const newDraftButton = isEntryShown('new-draft') && (
    <ActivityButton title="New document" active={false} toggle={false} onClick={newDraft} placement={placement}
      buttonProps={{ 'data-testid': 'activity-new-draft' }}><Add /></ActivityButton>
  );
  const hierarchyButton = isEntryShown('hierarchy') && plugin && !isMobile && (
    <ActivityButton title="Hierarchy" active={editorState.panelOpen} onClick={toggleHierarchy} placement={placement}>
      <AccountTree />
    </ActivityButton>
  );
  const aiButton = isEntryShown('ai-bridge') && (
    <ActivityButton title={aiBridgeTitle(mcp, aiActivity)} active={aiControlActive(mcp) || aiEntryOpen}
      pressed={aiEntryOpen} toggle={aiEntryHasWindow} onClick={() => { void openAiEntry(); }} placement={placement}>
      <Badge variant="dot" color="primary" invisible={!aiEntryBusy} data-testid="ai-bridge-busy-badge"
        aria-label={aiEntryBusy ? 'AI is working' : undefined} sx={AI_BUSY_BADGE_SX}>
        <Memory />
      </Badge>
    </ActivityButton>
  );
  const coreTop = (
    <>
      {newDraftButton}
      {isEntryShown('start') && (
        <ActivityButton title="Start" active={welcomeOpen} onClick={toggleWelcome} placement={placement}>
          <HomeOutlined />
        </ActivityButton>
      )}
      {isEntryShown('models') && sceneStore && (
        <Box data-recent-documents-trigger>
        <ActivityButton
          title={projectsEntryTooltip(projectsEntryName, recentModeLocked)}
          active={dashboardSnapshot.open}
          onClick={onProjectsClick}
          placement={placement}
          // The accessible name stays the entry title; the gesture hint is tooltip only.
          buttonProps={{ ...projectsButtonProps, 'aria-label': projectsEntryName, 'data-testid': 'activity-projects' }}
        >
          <FolderOpen />
          {/* One corner, two possible marks, unsaved wins. The ambient dot says
              "a writable project is open", which is worth knowing but never as
              urgent as "you have work that is not saved"; showing both would put
              two dots of different meaning in the same 6px corner. */}
          {sceneDirty ? (
            <DirtyDot
              size={6}
              title={unsavedTitle(sceneTransient)}
              sx={{ position: 'absolute', right: 6, top: 6 }}
            />
          ) : projectSnapshot.project && projectSnapshot.writable && (
            <Box
              sx={{
                position: 'absolute',
                right: 6,
                top: 6,
                width: 6,
                height: 6,
                borderRadius: '50%',
                bgcolor: 'primary.main',
              }}
            />
          )}
        </ActivityButton>
        </Box>
      )}
      {hierarchyButton}
      {isEntryShown('annotations') && (
        <ActivityButton title="Annotations" active={panelSnapshot.activePanel === 'annotations'} onClick={toggleAnnotations} placement={placement}>
          <PushPin />
        </ActivityButton>
      )}
    </>
  );

  const settingsButton = isEntryAllowed('settings') && !isSettingsLocked() && plugin && (
    <ActivityButton title="Settings" active={editorState.settingsOpen} onClick={toggleSettings} placement={placement}>
      <Settings />
    </ActivityButton>
  );

  // Mobile-only AR entry (moved here from the removed top bar). Shown on any
  // touch device whose WebXR supports AR.
  const xrPlugin = viewer.getPlugin<WebXRPluginAPI>('webxr');
  const hasTouchInput = isMobile || navigator.maxTouchPoints > 0;
  const arButton = isEntryAllowed('ar') && hasTouchInput && xrPlugin?.arSupported && (
    <ActivityButton title="Start AR" active={false} toggle={false} onClick={() => xrPlugin?.startAR()} placement={placement}>
      <ViewInAr />
    </ActivityButton>
  );

  // Use the compact menu without switching the desktop into phone layout.
  if ((isMobile || !showWorkspace) && !entryAllowlist) {
    const closeMenu = () => setMenuAnchor(null);
    const run = (fn: () => void) => () => { fn(); closeMenu(); };
    return (
      <Box
        sx={{
          position: 'fixed',
          top: 'calc(8px + env(safe-area-inset-top, 0px))',
          ...(isMobile ? { right: 8 } : { left: 4 }),
          zIndex: LEFT_PANEL_ZINDEX,
          display: 'flex', alignItems: 'center', pointerEvents: 'auto',
        }}
      >
        {isMobile && <LogoBadge hidden />}
        <Paper
          elevation={4}
          data-ui-panel
          sx={{
            borderRadius: 1, display: 'flex', alignItems: 'center',
            bgcolor: 'rgba(38,38,38,0.95)', backdropFilter: 'blur(calc(12px * var(--rv-ui-blur-scale, 1)))',
            '& .MuiIconButton-root': { width: 40, height: 34, borderRadius: 1, color: 'rgba(255,255,255,0.92)' },
            '& .MuiSvgIcon-root': { fontSize: 20 },
          }}
        >
          {showWorkspace && isEntryShown('multiuser') && <MultiuserButton placement="top" />}
          {showWorkspace && arButton}
          {/* The Recent flyout anchors here on mobile: its own row lives in
              the menu, which is closed while the flyout is up. */}
          <IconButton onClick={(e) => setMenuAnchor(e.currentTarget)} aria-label="Menu"
            sx={menuAnchor && !showWorkspace ? { '&&': { color: 'primary.main' } } : {}}
            aria-haspopup="menu" aria-expanded={!!menuAnchor} data-recent-documents-trigger>
            <MoreVert />
          </IconButton>
          {showWorkspace && RV_SERVE_INFO !== null && <DevToolbarButton placement="top" />}
        </Paper>
        {/* Fade preserves the 44px touch target while the mobile menu opens. */}
        {/* Keep the slot owners mounted when their panels open outside the menu. */}
        <Menu anchorEl={menuAnchor} open={!!menuAnchor} onClose={closeMenu} slots={{ transition: Fade }} keepMounted={!showWorkspace}>
          {!showWorkspace && (
            <Box component="li" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', px: 1 }} onClick={closeMenu}>
              {!isMobile && <LogoBadge />}
              {newDraftButton}
              {hierarchyButton}
              {pluginButtons}
              {isEntryShown('multiuser') && <MultiuserButton placement="top" />}
              {pluginBottomButtons}
              {arButton}
              {!isMobile && aiButton}
              {RV_SERVE_INFO !== null && <DevToolbarButton placement="top" />}
            </Box>
          )}
          {isEntryShown('start') && (
            <MenuItem onClick={run(toggleWelcome)} sx={{ fontSize: 13 }}>
              <ListItemIcon><HomeOutlined fontSize="small" /></ListItemIcon>
              <ListItemText>Start</ListItemText>
            </MenuItem>
          )}
          {isEntryShown('models') && sceneStore && (
            // Same gestures as the desktop button (W6): tap toggles the
            // dashboard and closes an open Recent flyout; right-click /
            // long-press toggles Recent and closes this menu.
            <MenuItem
              {...projectsButtonProps}
              onClick={(e) => { onProjectsClick(e); closeMenu(); }}
              data-testid="activity-projects-menu-item"
              title={projectsEntryTooltip(projectsEntryName, recentModeLocked)}
              sx={{ fontSize: 13 }}
            >
              <ListItemIcon><FolderOpen fontSize="small" /></ListItemIcon>
              <ListItemText>Projects</ListItemText>
            </MenuItem>
          )}
          {isEntryShown('annotations') && (
            <MenuItem onClick={run(toggleAnnotations)} sx={{ fontSize: 13 }}>
              <ListItemIcon><PushPin fontSize="small" /></ListItemIcon>
              <ListItemText>Annotations</ListItemText>
            </MenuItem>
          )}
          {isEntryAllowed('problems') && <ProblemsMenuItem onClick={run(() => { void toggleWindow('problems', undefined, viewer); })} />}
          {settingsButton && (
            <MenuItem onClick={run(toggleSettings)} sx={{ fontSize: 13 }}>
              <ListItemIcon><Settings fontSize="small" /></ListItemIcon>
              <ListItemText>Settings</ListItemText>
            </MenuItem>
          )}
          {showReportProblem && (
            <MenuItem onClick={run(() => setReportOpen(true))} sx={{ fontSize: 13 }}>
              <ListItemIcon>{reportIcon}</ListItemIcon>
              <ListItemText>Report a problem or suggest an improvement</ListItemText>
            </MenuItem>
          )}
          {showHelp && (
            <MenuItem onClick={run(() => openCurrentHelp(viewer))} sx={{ fontSize: 13 }}>
              <ListItemIcon><HelpOutline fontSize="small" /></ListItemIcon>
              <ListItemText>Help</ListItemText>
            </MenuItem>
          )}
          <MenuItem component="a" href="https://realvirtual.io/en/terms/#part-b" target="_blank" rel="noopener noreferrer"
            onClick={closeMenu} sx={{ fontSize: 13, minHeight: 44 }}>
            <ListItemText>Terms of use / Legal</ListItemText>
          </MenuItem>
        </Menu>
        {!isMobile && isEntryShown('ai-bridge') && (
          <AiBridgeDownloadDialog open={aiProbe === 'unreachable'} onClose={() => setAiProbe('idle')} />
        )}
        {reportDialog}
      </Box>
    );
  }

  // Desktop: flush, edge-to-edge vertical activity bar, full height from the top.
  return (
    <Box
      data-testid="activity-bar"
      data-ui-panel
      sx={{
        position: 'fixed', left: 0, top: 0, bottom: 0,
        width: ACTIVITY_BAR_WIDTH, zIndex: LEFT_PANEL_ZINDEX,
        display: 'flex', flexDirection: 'column', alignItems: 'center', gap: ACTIVITY_BAR_GAP, py: 0.5,
        ...ACTIVITY_BAR_SURFACE_SX, borderRight: ACTIVITY_BAR_EDGE, pointerEvents: 'auto',
      }}
    >
      {/* realvirtual logo — the top-left corner mark; opens the About modal. */}
      {(isEntryAllowed('about') || isEntryAllowed('start')) && (
        <>
          <LogoBadge hidden={!isEntryAllowed('about')} />
          {isEntryAllowed('about') && <Divider flexItem sx={{ mx: 0.75, my: 0.25, borderColor: 'rgba(255,255,255,0.12)' }} />}
        </>
      )}
      {coreTop}
      {pluginButtons.length > 0 && hasCoreTopEntries && (
        <Divider flexItem sx={{ mx: 0.75, my: 0.25, borderColor: 'rgba(255,255,255,0.12)' }} />
      )}
      {pluginButtons}
      {/* Spacer pushes the bottom group (Multiuser, Settings) down (VSCode convention). */}
      <Box sx={{ flex: 1 }} />
      {/* Lowest-left entry above the bottom group — next to where the panel opens. */}
      {isEntryAllowed('problems') && <ProblemsButton placement={placement} />}
      {isEntryShown('multiuser') && <MultiuserButton placement={placement} />}
      {pluginBottomButtons}
      {/* Always offered — except where a deploy removed the entry through the
          feature matrix; `isEntryAllowed` still beats "always visible". */}
      {isEntryShown('ai-bridge') && (
        <Box sx={{ position: 'relative', display: 'flex', justifyContent: 'center', width: '100%' }}>
          {aiButton}
          <Box ref={setAgentActivityAnchor} data-agent-activity-anchor
            sx={{ position: 'absolute', left: 'calc(100% + 6px)', top: '50%',
              transform: 'translateY(-50%)', pointerEvents: 'none' }} />
        </Box>
      )}
      {settingsButton}
      {showReportProblem && (
        <Box data-testid="activity-report-problem" data-activity-group="bottom">
          <ActivityButton title="Report a problem or suggest an improvement" active={reportOpen} toggle={false}
            onClick={() => setReportOpen(true)} placement={placement}>
            {reportIcon}
          </ActivityButton>
        </Box>
      )}
      {/* The way out of the product into the documentation. */}
      {showHelp && <HelpButton placement={placement} />}
      {/* Dev server only, also available in CONNECT embed. */}
      {RV_SERVE_INFO !== null && <DevToolbarButton placement={placement} />}
      {isEntryShown('ai-bridge') && (
        <AiBridgeDownloadDialog open={aiProbe === 'unreachable'} onClose={() => setAiProbe('idle')} />
      )}
      {reportDialog}
    </Box>
  );
}
