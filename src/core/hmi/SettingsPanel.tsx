// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readLocalStorage, writeLocalStorage } from '../rv-safe-storage';
import { isReleased } from '../rv-release-gate';
import { SETTINGS_LAST_TAB_KEY } from './rv-storage-keys';

/**
 * SettingsPanel — the Settings left-docked window.
 *
 * Extracted from TopBar so the activity bar can open it via leftPanelManager
 * without TopBar owning the (large) tab UI. Renders a grouped side navigation
 * (plan-2320) and the selected section's body inside a resizable LeftPanel.
 * At a panel width >= SETTINGS_SPLIT_MIN_WIDTH (desktop) the navigation sits
 * beside the body; narrower (and on mobile) it is a list that drills into one
 * section with a back arrow.
 */

import { useCallback, useState, useEffect, useRef, type KeyboardEvent } from 'react';
import { Box, Typography, Link } from '@mui/material';
import { useViewer } from '../../hooks/use-viewer';
import { useMobileLayout } from '../../hooks/use-mobile-layout';
import { LeftPanel, clampWidth } from './LeftPanel';
import { SETTINGS_PANEL_WIDTH, SETTINGS_SPLIT_MIN_WIDTH, SETTINGS_NAV_WIDTH } from './layout-constants';
import { isTabLocked } from './rv-app-config';
import { LazyPanelBoundary } from './LazyPanelBoundary';
import { deferredComponent, DeferredScope } from './deferred-component';
import { usePluginSettingsSections, PluginSettingsTabContent } from './PluginSettingsTabs';
import { useSettingsSectionRequest, clearRequestedSettingsTab } from './settings-tab-store';
import {
  FIXED_SETTINGS_SECTIONS, groupSettingsItems, resolveSettingsValue, settingsGroupOf,
  type FixedSettingsId, type SettingsNavItem,
} from './settings-sections';
import { SettingsNav, SettingsSectionHeader, SETTINGS_TABPANEL_ID, settingsNavDomId } from './settings-nav';
import { SettingsSearchField } from './settings/SettingsSearchField';
import { SettingsAnchorWindow } from './settings/SettingsAnchorWindow';
import { SettingsAnchorTab, clearSettingsAnchor, getSettingsAnchor } from './settings-anchor-store';
import { requestSettingsSection } from './settings-tab-store';
import { AiBridgeGate } from './AiBridgeGate';
import { useDevTestApi } from './use-dev-test-api';
import { formatVersionFull } from '../rv-version';

// ── Code-split settings tabs (plan-344 Phase 4) ─────────────────────────────
// Settings are a configuration surface, not a runtime one: a session may never
// open them, and most sessions open at most one or two tabs. The tab BODIES were
// nevertheless part of the startup bundle. Unlike the Matrix / Layout Library,
// these already unmount on tab switch (`{activeFixedValue === N && …}` below) and
// hold no long-lived local state, so the existing gate is exactly the gate lazy
// loading needs — nothing about the tab lifecycle changes here.
/** The registered window (plan-2578 P4, core-window-openers). */
const SETTINGS_WINDOW = { panelId: 'settings' } as const;
const BackupTab =deferredComponent(() => import('./settings/ModelTab').then(m => ({ default: m.BackupTab })));
const DocumentSettingsTab = deferredComponent(() => import('./settings/DocumentSettingsTab'));
const MouseTab = deferredComponent(() => import('./settings/MouseTab').then(m => ({ default: m.MouseTab })));
const VisualTab = deferredComponent(() => import('./settings/VisualTab').then(m => ({ default: m.VisualTab })));
const SimulationTab = deferredComponent(() => import('./settings/SimulationTab').then(m => ({ default: m.SimulationTab })));
const InterfacesTab = deferredComponent(() => import('./settings/InterfacesTab').then(m => ({ default: m.InterfacesTab })));
const MultiuserTab = deferredComponent(() => import('./settings/MultiuserTab').then(m => ({ default: m.MultiuserTab })));
const McpTab = deferredComponent(() => import('./settings/McpTab').then(m => ({ default: m.McpTab })));
const ConnectChannelRow = deferredComponent(() => import('./settings/ConnectChannelRow').then(m => ({ default: m.ConnectChannelRow })));
const AiSetupSection = deferredComponent(() => import('./settings/AiSetupSection').then(m => ({ default: m.AiSetupSection })));
const AiBridgeQuietGate = deferredComponent(() => import('./settings/AiSetupSection').then(m => ({ default: m.AiBridgeQuietGate })));
const DevToolsTab = deferredComponent(() => import('./settings/DevToolsTab').then(m => ({ default: m.DevToolsTab })));
const TestsTab = deferredComponent(() => import('./settings/TestsTab').then(m => ({ default: m.TestsTab })));
const GroupsTab = deferredComponent(() => import('./settings/GroupsTab').then(m => ({ default: m.GroupsTab })));
const HelpDiagnosticsTab = deferredComponent(() => import('./settings/HelpDiagnosticsTab').then(m => ({ default: m.HelpDiagnosticsTab })));
const ScriptConsentList = deferredComponent(() => import('./settings/ScriptConsentList').then(m => ({ default: m.ScriptConsentList })));
const TrustedCodeSourcesEditor = deferredComponent(() => import('./settings/TrustedCodeSourcesEditor').then(m => ({ default: m.TrustedCodeSourcesEditor })));
const NativeConsentList = deferredComponent(() => import('./settings/NativeConsentList').then(m => ({ default: m.NativeConsentList })));

const LS_KEY_SETTINGS_WIDTH = 'rv-settings-panel-width';
const SETTINGS_MIN_WIDTH = 360;
const SETTINGS_MAX_WIDTH = 900;

/** Default `order` of a plugin settings tab without one. */
const PLUGIN_TAB_DEFAULT_ORDER = 500;

interface SettingsPanelProps {
  onClose: () => void;
}

export function SettingsPanel({ onClose }: SettingsPanelProps) {
  const viewer = useViewer();
  const [searching, setSearching] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const jumpLabels = useRef<Record<string, string>>({});
  const reportUnavailable = useCallback((id: string) => setUnavailable(jumpLabels.current[id] ?? id), []);
  useEffect(() => () => clearSettingsAnchor(), []);
  const isMobile = useMobileLayout();
  // null = nothing chosen yet -> the remembered section, else the first visible one.
  const [chosenId, setChosenId] = useState<string | null>(null);
  // plan-2499 F3: null until "Set up AI" read CONNECT's status once; true = CONNECT can show its own consent, so
  // the browser dialog does not open by itself (AiBridgeQuietGate).
  const [aiSetupPrimary, setAiSetupPrimary] = useState<boolean | null>(null);
  const pluginSections = usePluginSettingsSections(viewer);
  const muPlugin = viewer.getPlugin('multiuser');
  // The Tests tab appears only where the test API actually answers — asked once
  // per session, never inferred from the build mode (see core/rv-dev-api.ts).
  // `null` (no answer yet, or none to be had) keeps the tab out, which is the
  // state of every delivered build: a visitor of the public demo clicked
  // "Run Tests", the static host answered `index.html` with HTTP 200, and the
  // tab showed them the JSON parser's "Unexpected token '<'".
  const devTestApi = useDevTestApi();

  // ── Navigation entries ────────────────────────────────────────────────────
  // Fixed sections (settings-sections.ts) and plugin `settings-tab` slots, grouped by
  // their navigation group (fixed rank) and sorted by `order` inside a group. A group
  // never changes visibility — these are today's rules, unchanged:
  const fixedVisible: Record<FixedSettingsId, boolean> = {
    document: isReleased('modelSettings.topNode') && !isTabLocked('document'),
    visual: !isTabLocked('visual'),
    mouse: !isTabLocked('mouse'),
    simulation: !isTabLocked('simulation'),
    interfaces: !isTabLocked('interfaces'),
    multiuser: !isTabLocked('multiuser') && !!muPlugin,
    // AI is not hidden on mobile: the mobile activity bar has no room for the AI button,
    // so this tab is the ONLY mobile entry to the bridge (plan-366, decision 7).
    mcp: !isTabLocked('mcp') && !!viewer.getPlugin('mcp-bridge'),
    groups: !isTabLocked('groups'),
    model: !isTabLocked('model'),
    // Dev Tools / Tests are developer tabs — hidden on mobile.
    devtools: !isMobile && !isTabLocked('devtools'),
    tests: !isMobile && !isTabLocked('tests') && devTestApi !== null,
    // Script consents (Security): always visible, like main's tab 14 (no lock id).
    security: true,
    help: true,
  };
  const items: SettingsNavItem[] = [
    ...FIXED_SETTINGS_SECTIONS.filter(s => fixedVisible[s.id]),
    ...pluginSections.map(({ id, entry }) => ({
      id,
      label: entry.label ?? 'Tab',
      group: settingsGroupOf(entry.group, entry.pluginId),
      order: entry.order ?? PLUGIN_TAB_DEFAULT_ORDER,
    })),
  ];
  const groups = groupSettingsItems(items);
  const ordered = groups.flatMap(g => g.items);
  const isVisible = (id: string | null | undefined) => !!id && ordered.some(i => i.id === id);

  // Which section is open: this session's choice (a request becomes one) > the section
  // stored for this installation (by STABLE id) > the first visible one. A choice that
  // is no longer visible (plugin switched off, mode change, lock) falls back to the
  // first visible section on the next render.
  const storedId = readLocalStorage(SETTINGS_LAST_TAB_KEY);
  const activeId = chosenId !== null
    ? (isVisible(chosenId) ? chosenId : ordered[0]?.id ?? null)
    : (isVisible(storedId) ? storedId : ordered[0]?.id ?? null);
  const activeItem = ordered.find(i => i.id === activeId);
  // The fixed bodies below are gated by today's numeric values (plan-2320 2.5).
  const activeFixedValue = FIXED_SETTINGS_SECTIONS.find(s => s.id === activeId)?.value ?? -1;
  const selectSection = (id: string) => {
    const anchor = getSettingsAnchor();
    if (anchor && anchor.tabId !== id) clearSettingsAnchor(anchor.seq);
    setUnavailable(null);
    setChosenId(id);
    if (isVisible(id)) writeLocalStorage(SETTINGS_LAST_TAB_KEY, id);
  };

  const [width, setWidth] = useState<number>(() => {
    const stored = Number(readLocalStorage(LS_KEY_SETTINGS_WIDTH));
    return clampWidth(stored, SETTINGS_MIN_WIDTH, SETTINGS_MAX_WIDTH) === stored && stored
      ? stored : SETTINGS_PANEL_WIDTH;
  });
  const handleResize = (w: number) => {
    setWidth(w);
    try { writeLocalStorage(LS_KEY_SETTINGS_WIDTH, String(w)); } catch { /* ignore */ }
  };
  const isWide = !isMobile && width >= SETTINGS_SPLIT_MIN_WIDTH;

  // Drill-in mode (narrow / mobile): list of sections, or one section with a back arrow.
  // It opens on the list unless a request is pending; a section that was open in the
  // wide layout stays open when the panel becomes narrow.
  const request = useSettingsSectionRequest();
  const [drillOpen, setDrillOpen] = useState<boolean>(() => isWide || request !== null);
  useEffect(() => { if (isWide) setDrillOpen(true); }, [isWide]);
  const backRef = useRef<HTMLButtonElement>(null);
  const focusBackPending = useRef(false);
  const focusNavIdPending = useRef<string | null>(null);

  // Honour an external "open on section X" request (e.g. the AI activity button →
  // the AI section). Consumed once so a later manual change isn't overridden.
  // Numeric values are translated here (fixed 0..13, plugin 100 + unfiltered index).
  useEffect(() => {
    if (request == null) return;
    const id = request.id
      ?? (request.value !== undefined ? resolveSettingsValue(request.value, viewer.uiRegistry) : null);
    if (id !== null) {
      selectSection(id); // a request wins and becomes the remembered section
      setDrillOpen(true);
    }
    clearRequestedSettingsTab();
  }, [request]);

  useEffect(() => {
    const anchor = getSettingsAnchor();
    if (anchor && !isVisible(anchor.tabId)) clearSettingsAnchor(anchor.seq);
  });
  const onNavSelect = (id: string) => {
    selectSection(id);
    if (!isWide) {
      focusBackPending.current = true;
      setDrillOpen(true);
    }
  };
  const goBack = () => {
    focusNavIdPending.current = activeId;
    clearSettingsAnchor();
    setDrillOpen(false);
  };
  // Focus follows the user's drill-in / back (never on open — no focus stealing).
  useEffect(() => {
    if (isWide) return;
    if (drillOpen && focusBackPending.current) {
      focusBackPending.current = false;
      backRef.current?.focus();
    } else if (!drillOpen && focusNavIdPending.current !== null) {
      const id = focusNavIdPending.current;
      focusNavIdPending.current = null;
      document.getElementById(settingsNavDomId(id))?.focus();
    }
  }, [drillOpen, isWide]);
  const onSectionKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    e.preventDefault(); e.stopPropagation(); // back to the list, not closing the panel
    goBack();
  };

  // Keep leftPanelManager's tracked width in sync with the real (possibly
  // persisted/resized) panel width, so floating viewport controls and the
  // camera offset shift to the correct position immediately.
  const lpm = viewer.leftPanelManager;
  useEffect(() => {
    if (lpm.getActiveWidth('left') !== width) lpm.open('settings', width);
  }, [lpm, width]);

  const body = (
    <Box
      role="tabpanel"
      id={SETTINGS_TABPANEL_ID}
      aria-labelledby={isWide && activeId ? settingsNavDomId(activeId) : undefined}
      aria-label={isWide ? undefined : activeItem?.label}
      sx={{ flex: 1, overflow: 'auto', minHeight: 0, px: 0.75, py: 1 }}
    >
      {/* Tab content - minHeight: 0 for correct flexbox scrolling.
          One boundary for all tabs: only ever one is mounted, and a chunk that
          fails to load must not take the surrounding Settings window with it. */}
        {unavailable && <Box role="status">“{unavailable}” is not available in the current mode. <button onClick={() => setUnavailable(null)}>Dismiss</button></Box>}
        <SettingsAnchorTab.Provider value={activeId}>
        <LazyPanelBoundary key={activeId} label="Settings tab" onError={() => { const a = getSettingsAnchor(); if (a?.tabId === activeId) clearSettingsAnchor(a.seq); }}>
        <DeferredScope>
        <SettingsAnchorWindow tabId={activeId} onUnavailable={reportUnavailable} />
        {activeFixedValue === 0 && !isTabLocked('model') && <BackupTab />}
        {activeFixedValue === 15 && !isTabLocked('document') && <DocumentSettingsTab />}
        {activeFixedValue === 9 && !isTabLocked('mouse') && <MouseTab />}
        {activeFixedValue === 1 && !isTabLocked('visual') && <VisualTab />}
        {activeFixedValue === 12 && !isTabLocked('simulation') && <SimulationTab />}
        {activeFixedValue === 3 && !isTabLocked('interfaces') && <InterfacesTab />}
        {activeFixedValue === 4 && !isTabLocked('multiuser') && muPlugin && <MultiuserTab />}
        {/* The gate is in front of the MOUNT, not in the button that opens this
            tab: this tab is directly reachable and is the only mobile entry, so a
            click-handler check would be walked around. `<McpTab />` is a lazy
            element — creating it does not fetch its chunk, only rendering does. */}
        {/* plan-668: the CONNECT channel row is NOT behind the gate — the channel is
            CONNECT infrastructure (SolidCraft, server log), on whether or not AI control is.
            plan-2499: the setup checklist is not behind the gate either — "Enable AI" is how a device
            without the browser consent gets one (CONNECT's dialog shows the same text word for word). */}
        {activeFixedValue === 5 && !isTabLocked('mcp') && viewer.getPlugin('mcp-bridge') && (
          <>
            <ConnectChannelRow />
            <AiSetupSection onFirstStatus={setAiSetupPrimary} />
            {aiSetupPrimary === true && <AiBridgeQuietGate><McpTab /></AiBridgeQuietGate>}
            {aiSetupPrimary === false && <AiBridgeGate><McpTab /></AiBridgeGate>}
          </>
        )}
        {activeFixedValue === 6 && !isTabLocked('devtools') && <DevToolsTab />}
        {activeFixedValue === 7 && !isTabLocked('tests') && devTestApi !== null && <TestsTab />}
        {activeFixedValue === 8 && !isTabLocked('groups') && <GroupsTab />}
        {activeFixedValue === 13 && <HelpDiagnosticsTab />}
        {activeFixedValue === 14 && <><TrustedCodeSourcesEditor /><ScriptConsentList /><NativeConsentList /></>}
        {activeId !== null && activeId.startsWith('plugin:') && (
          <PluginSettingsTabContent viewer={viewer} sectionId={activeId} />
        )}
        </DeferredScope>
        </LazyPanelBoundary>
        </SettingsAnchorTab.Provider>
    </Box>
  );

  return (
    <LeftPanel
      title="Settings"
      onClose={onClose}
      // X = `ui.panel.close {panelId:'settings'}` (plan-2578 P4); onClose without the opener.
      registeredWindow={SETTINGS_WINDOW}
      width={width}
      resizable
      minWidth={SETTINGS_MIN_WIDTH}
      maxWidth={SETTINGS_MAX_WIDTH}
      onResize={handleResize}
    >
      <SettingsSearchField sections={ordered} plugins={pluginSections} onSearching={setSearching} onSelect={item => {
        if (item.anchor) jumpLabels.current[item.anchor] = item.label;
        requestSettingsSection(item.tabId, item.anchor);
      }} />
      {searching ? (isWide ? body : null) : isWide ? (
        <Box sx={{ flex: 1, minHeight: 0, display: 'flex' }}>
          <Box sx={{ width: SETTINGS_NAV_WIDTH, flexShrink: 0, overflowY: 'auto', borderRight: '1px solid rgba(255,255,255,0.08)' }}>
            <SettingsNav groups={groups} selectedId={activeId} onSelect={onNavSelect} variant="column" />
          </Box>
          {body}
        </Box>
      ) : drillOpen && activeItem ? (
        <Box sx={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }} onKeyDown={onSectionKeyDown}>
          <SettingsSectionHeader title={activeItem.label} onBack={goBack} backRef={backRef} />
          {body}
        </Box>
      ) : (
        <Box sx={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
          <SettingsNav groups={groups} selectedId={activeId} onSelect={onNavSelect} variant="list" />
        </Box>
      )}

      {/* Version footer — always visible, independent of the active tab. */}
      <Box
        sx={{
          flexShrink: 0,
          px: 1.5,
          py: 0.5,
          borderTop: '1px solid rgba(255,255,255,0.08)',
          display: 'flex',
          alignItems: 'baseline',
          gap: 0.75,
          flexWrap: 'wrap',
        }}
      >
        <Typography
          variant="caption"
          title="realvirtual build version"
          sx={{ color: 'rgba(255,255,255,0.92)', fontFamily: 'monospace', fontSize: 13 }}
        >
          realvirtual {formatVersionFull()}
        </Typography>
        <OpenSourceLicensesLink />
      </Box>
    </LeftPanel>
  );
}

/**
 * "Open-source licenses" — opens the THIRD-PARTY-NOTICES.txt every build ships next to
 * index.html (plan-544 F7). Relative to the deploy base, so it works on every channel
 * (hosted sub-paths, CONNECT's /webviewer, a customer workspace). The dev server answers the
 * same URL with a development preview.
 */
export function OpenSourceLicensesLink() {
  return (
    <Link
      href={`${import.meta.env.BASE_URL}THIRD-PARTY-NOTICES.txt`}
      target="_blank"
      rel="noopener noreferrer"
      underline="hover"
      title="Third-party software notices"
      data-testid="settings-open-source-licenses"
      sx={{ color: 'rgba(255,255,255,0.92)', fontSize: 13, '&:hover': { color: '#ffffff' } }}
    >
      · Open-source licenses ↗
    </Link>
  );
}
