// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * ConnectPanel — LeftPanel for realvirtual CONNECT gateway configuration.
 *
 * Sections:
 *   1. Server URL input + Connect/Disconnect + status indicator
 *   2. Interface list (accordion per interface, online/offline, signal count)
 *   3. Add Interface dialog
 *   4. Signal Browser table (discovery results with checkboxes)
 *   5. Bind Selected action
 */

import { useModelProvenance } from '../rv-model-provenance';
import { commandRegistry } from './rv-command-registry';
import { ensureConnectCommandsRegistered } from './connect-commands';
import { clearConnectOptionsRequest } from './connect-state';
import { getOpenDocumentBase } from '../editor/active-asset-store';
import { writeLocalStorage } from '../rv-safe-storage';
import { lazy, Suspense, useState, useSyncExternalStore, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { Box, Typography, IconButton, Button, Divider, Tooltip, Alert, Snackbar, Menu, MenuItem } from '@mui/material';
import { Article, Settings, ContentCopy, Check } from '@mui/icons-material';
import { useConnectInterfaceCreate } from './connect-interface-create-ui';
import { connectModelValuesAllowed, connectMutationRefusal, getConnectLease, subscribeConnectLease, usesDocumentLease } from './connect-document-lease';
import ConnectFileSection from './ConnectFileSection';
import { useViewer } from '../../hooks/use-viewer';
import { getConnectFileStatus, subscribeConnectFileStatus } from './connect-file-status';
import { ConnectStatusLine } from './connect/ConnectStatusLine';
import { BridgesWindow } from './connect/BridgesWindow';
import { getConnectBridgesOpen, subscribeConnectBridgesOpen, getConnectBridgesUnavailableReason, subscribeConnectBridgesAvailability } from './connect-window-openers';
import { getConnectBridges, subscribeConnectBridges } from './connect-state';
import { useCompactHeight } from '../../hooks/use-compact-height';
import { keyEventBelongsToViewer, isEditableEvent } from '../engine/rv-selection-manager';
import { isEscapeClaimed } from './window-stack';
import { loadConnectFocus, saveConnectFocus, loadConnectCompact, saveConnectCompact } from './connect/connect-panel-hooks';
import { SewUdpImportDialog } from './connect-sew-udp-import';
import { LeftPanel } from './LeftPanel';
import { AddActionButton } from './rv-add-action-button';
import { CONNECT_PANEL_MIN_WIDTH, CONNECT_PANEL_MAX_WIDTH, LS_KEY_CONNECT_PANEL_WIDTH, getStoredConnectPanelWidth } from './layout-constants';
import { RV_SCROLL_CLASS, DIVIDER, FS, ICON_SIZE, ACCENT, INK_LOW, INK_MID, MONO } from './shared-sx';
import { subscribeConnectStore, getConnectSnapshot, setActiveInterface, requestConnectInterfaceEdit, applyHeldConnectConfig, getConnectConfigNotice, subscribeConnectConfigNotice, nextInterfaceId, getAvailableInterfaceTypes } from './connect-state';
import { importVariableList } from './connect-signal-ops';
import { useUIVisible } from './ui-context-store';
import { subscribeViewLockPolicy, getViewLockPolicy } from '../rv-view-lock-policy';
import { useThrottledSignalValue } from '../../hooks/use-throttled-signal';
import { updateInterface, fetchMirrors } from './connect-config-ops';
import { CONNECT_INTERFACE_TYPES } from './connect-profiles';
import type { ConnectInterface, ConnectSignalMapping } from './connect-types';
import { ISA_RED, ISA_AMBER } from './isa-colors';
import { connectStreamBlock } from './connect-stream';
import { historianStore } from './historian-store';
import { WarningAmber } from '@mui/icons-material';
import { getLicenseSnapshot, subscribeLicenseStore } from './license-store';
import { deriveLicensePresentation, deriveRegisterConnectPresentation } from './license-presentation';
import { RegisterConnectCard } from './RegisterConnectCard';
import { ConfirmActionDialog, type ConfirmAction } from './ConfirmActionDialog';
import { ConnectOptionsWindow, type ConnectOptionsSection } from './ConnectOptionsWindow';
const ConnectPerformanceSummary = lazy(() => import('./connect-performance-summary').then(m => ({ default: m.ConnectPerformanceSummary })));
import { ConnectUpdateNotice } from './ConnectUpdateNotice';
import { ConnectDownloadLinks, interfaceTypeLabel } from './connect-panel-shared';
import { isSparkplugInterface } from './connect-interface-kind';
import { markConnectPanelCommitted } from './connect-panel-readiness';
import { statusAge } from './connect-staleness';
import { isWriteGateReadOnly, useWriteGateDecisions } from './connect-write-gate-store';
import { loadExpandedIface, saveExpandedIface } from './connect/connect-panel-hooks';
import { useBridges, mirrorRoleFor, AddMappingDialog } from './connect/BridgeSection';
import { interfaceSignals, interfaceSignalCount, ConnectWriteDropNotice, ConnectCapabilities, ConnectOpener, SignalBudgetIndicator } from './connect/connect-panel-parts';
import { statusDisplay, InterfaceCard } from './connect/InterfaceCard';
import { SignalListView } from './connect/SignalListView';
import { AddInterfaceDialog } from './connect/AddInterfaceDialog';
import { EditInterfaceDialog } from './connect/EditInterfaceDialog';
import { ImportTagTableDialog } from './connect/ImportTagTableDialog';
import { ConnectLogDialog } from './connect/ConnectLogDialog';
import { BrowseWindow } from './connect/BrowseWindow';
import {
  closeConnectOptionsWindow, getConnectOptionsWindow, noteConnectOptionsIntent, openConnectOptionsWindow,
  subscribeConnectOptionsWindow,
} from './connect-options-window-store';
import { requestWindow, requestWindowClose, toggleWindow } from './register-window';

/** The docked CONNECT window (registered by connect-plugin, plan-2578 P4). */
const CONNECT_WINDOW = { panelId: 'connect' } as const;

/** Shared horizontal inset for CONNECT sections, in MUI spacing units (12 px). */
const CONNECT_PANEL_EDGE = 1.5;

export { ConnectDownloadLinks, interfaceEndpointLabel, interfaceTypeLabel } from './connect-panel-shared';
export { interfaceStatusColor, interfacePowerColor, interfaceStatusShort, InterfaceCard } from './connect/InterfaceCard';
export { type SignalBudgetPresentation, signalBudgetPresentation, SignalBudgetIndicator, ConnectOpener, ConnectCapabilities, SignalLimitNotice, SignalIssueBadge, ConnectWriteDropNotice, type SignalBudgetGate, signalBudgetGate } from './connect/connect-panel-parts';
export { AddInterfaceDialog } from './connect/AddInterfaceDialog';
export { PlcSimAdvancedFieldsBlock, PviFieldsBlock, S7FieldsBlock, MitsubishiFieldsBlock, WinmodY200FieldsBlock } from './connect/fields/plc-fields';
export { KukaFieldsBlock, KukaRsiFieldsBlock, UniversalRobotsFieldsBlock, IgusRebelFieldsBlock, RoboDkFieldsBlock, WandelbotsNovaFieldsBlock } from './connect/fields/robot-fields';
export { UdpFieldsBlock, WebSocketRealtimeFieldsBlock } from './connect/fields/network-fields';
export { saveErrorText, EditInterfaceDialog } from './connect/EditInterfaceDialog';
export { computeFilterAutoOpen, SignalListView } from './connect/SignalListView';
export { MqttTopicEditDialog } from './connect/MqttTopicEditDialog';
export { ImportTagTableDialog } from './connect/ImportTagTableDialog';
export { type BridgesApi, mirrorRoleFor, AddMappingDialog } from './connect/BridgeSection';

// The panel itself is lazy: its configuration owner is ready on the first render
// and stays mounted independently of the information popover and file status.
const ConnectWriteSeatNotice = lazy(() => import('./ConnectWriteSeatNotice'));

/**
 * Shared empty array for the `overLimitSignals` prop (plan-344 Phase 3.3).
 * A `?? []` literal produces a NEW array on every ConnectPanel render, which
 * invalidated `useMemo(() => new Set(overLimitSignals))` inside SignalListView
 * every single time — and through it every memoised row. One frozen module-level
 * constant makes the "no signals over the limit" case referentially stable.
 */
const EMPTY_SIGNAL_NAMES: readonly string[] = Object.freeze([]);

/** Layout of the expanded interface card: fills the remaining panel height and shrinks with it (plan: signal list reaches the bottom edge). */
export const EXPANDED_IFACE_SX = {
  flex: '1 1 auto', minHeight: 220, display: 'flex', flexDirection: 'column', overflow: 'hidden',
} as const;

function ReadOnlySignalValue({ name, viewer }: { name: string; viewer: ReturnType<typeof useViewer> }) {
  const value = useThrottledSignalValue(viewer.signalStore ?? null, name);
  return <Typography>{name}: {value === undefined ? '\u2014' : String(value)}</Typography>;
}

export function ConnectPanel() {
  const showSignalList = useUIVisible('signal-list');
  const policy = useSyncExternalStore(subscribeViewLockPolicy, getViewLockPolicy, getViewLockPolicy);
  const viewer = useViewer();
  const provenance = useModelProvenance();
  const creation = useConnectInterfaceCreate(viewer);
  const lpm = viewer.leftPanelManager;
  const panelSnap = useSyncExternalStore(lpm.subscribe, lpm.getSnapshot);
  const gatewaySnap = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const bridgesUnavailableReason = useSyncExternalStore(subscribeConnectBridgesAvailability, getConnectBridgesUnavailableReason);
  const snap = usesDocumentLease() && !connectModelValuesAllowed() ? { ...gatewaySnap, interfaces: [] } : gatewaySnap;

  // Same rule the connect plugin attaches the stream with — imported, not restated, so this
  // explanation cannot describe behaviour the plugin has since changed.
  const streamBlock = connectStreamBlock(!!viewer.lastLoadResult, provenance.trusted);
  const licenseSnap = useSyncExternalStore(subscribeLicenseStore, getLicenseSnapshot);
  // Historian status is polled by the trend-plugin toolbar button while
  // connected; the panel only reads it (recording-fault line + settings warning).
  const historianSnap = useSyncExternalStore(historianStore.subscribe, historianStore.getSnapshot, historianStore.getSnapshot);
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  // The Settings window's state outlives this lazy panel (plan-2578 P4, Codex
  // P4-6): its opener, registered by the connect plugin, writes it.
  const optionsWindow = useSyncExternalStore(subscribeConnectOptionsWindow, getConnectOptionsWindow);
  const optionsOpen = optionsWindow.open;
  const [registrationFocusRequest, setRegistrationFocusRequest] = useState<number>();
  const [originCopyState, setOriginCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyOrigin = useCallback(async () => {
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(location.origin);
      setOriginCopyState('copied');
      setTimeout(() => setOriginCopyState(state => state === 'copied' ? 'idle' : state), 1500);
    } catch {
      setOriginCopyState('failed');
    }
  }, []);
  // Every Settings trigger of this panel is a view of `ui.panel.open` /
  // `ui.panel.toggle {panelId:'connect-options'}` (commands-mcp 2); the section
  // and the focus-return element ride along as the open intent.
  const openOptions = useCallback((section: ConnectOptionsSection = 'connection', trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null, activate = false) => {
    noteConnectOptionsIntent({ section, trigger, activate });
    void requestWindow('open', 'connect-options', undefined, viewer);
  }, [viewer]);
  // The continuation of `connect.openPanel` / a license request (an
  // implementation, not a trigger): it writes the window state itself.
  useEffect(() => {
    if (!snap.optionsRequest) return;
    if (snap.optionsRequest.section === 'register') {
      closeConnectOptionsWindow();
      setRegistrationFocusRequest(previous => (previous ?? 0) + 1);
    } else {
      openConnectOptionsWindow(snap.optionsRequest.section, document.activeElement instanceof HTMLElement ? document.activeElement : null,
        snap.optionsRequest.activate ?? false);
    }
    clearConnectOptionsRequest();
  }, [snap.optionsRequest]);
  const [editIface, setEditIface] = useState<ConnectInterface | null>(null);
  // undefined means no choice yet; null is an explicit collapse and must stay closed.
  const [expandedIface, setExpandedIface] = useState<string | null | undefined>(() =>
    snap.interfaces.length === 1 ? snap.interfaces[0].id : loadExpandedIface() ?? undefined);
  useEffect(() => {
    if (snap.interfaces.length !== 1) return;
    const id = snap.interfaces[0].id;
    setExpandedIface(previous => previous === undefined || (previous !== null && previous !== id) ? id : previous);
  }, [snap.interfaces]);
  const [importOpen, setImportOpen] = useState(false);
  const [importTarget, setImportTarget] = useState<string | null>(null);
  const [sewUdpImportOpen, setSewUdpImportOpen] = useState(false);
  const [variableImportNotice, setVariableImportNotice] = useState<{ severity: 'error' | 'warning'; text: string } | null>(null);
  // The log window's open state lives in the CONNECT store (plan-562 F11): the
  // no-data notice offers "Open log" from over the 3D view, where this panel is
  // closed, so the flag must be settable from outside this component.
  const logOpen = snap.logOpen === true;
  // Bridges (mirror rules + 1:1 signal mappings) — null while unloaded / unsupported gateway.
  const bridges = useBridges(snap.state === 'connected');
  // plan-2024 F3: a push arrived while an edit was open - the new config is held, not applied.
  const configNotice = useSyncExternalStore(subscribeConnectConfigNotice, getConnectConfigNotice);
  const fileStatus = useSyncExternalStore(subscribeConnectFileStatus, getConnectFileStatus);
  useSyncExternalStore(subscribeConnectLease, getConnectLease);
  const showFileStatus = fileStatus.pushMode || !!fileStatus.conflict || usesDocumentLease()
    || fileStatus.state === 'not-saved' || !!fileStatus.previousSaveError;
  // Open the Add-Mapping dialog; a string pre-fills the source signal (signal-row bridge action).
  const [mappingDialog, setMappingDialog] = useState<{ sourceSignal: string; initial?: ConnectSignalMapping } | null>(null);
  // Pending destructive action awaiting confirmation (interface delete).
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  // plan-562 F8: a "Read only, don't ask again" is not part of the gateway
  // snapshot, so the card needs its own subscription to show the chip that is
  // the only way back from that decision.
  useWriteGateDecisions();

  // Persist which interface is expanded so it survives a browser reload.
  useEffect(() => { saveExpandedIface(expandedIface ?? null); }, [expandedIface]);

  const [focusPreference, setFocusPreference] = useState(loadConnectFocus);
  const toggleFocus = useCallback(() => setFocusPreference(value => !value), []);
  const [compactOverride, setCompactOverride] = useState(loadConnectCompact);
  const [densityAnchor, setDensityAnchor] = useState<HTMLElement | null>(null);
  const compact = useCompactHeight(compactOverride);
  const bridgesOpen = useSyncExternalStore(subscribeConnectBridgesOpen, getConnectBridgesOpen);
  const bridgeCache = useSyncExternalStore(subscribeConnectBridges, getConnectBridges);
  useEffect(() => { saveConnectFocus(focusPreference); }, [focusPreference]);
  useEffect(() => { saveConnectCompact(compactOverride); }, [compactOverride]);
  const contentRoot = useRef<HTMLDivElement>(null);
  const [registrationVisible, setRegistrationVisible] = useState(false);
  useLayoutEffect(() => {
    const root = contentRoot.current;
    if (!root) return;
    const update = () => setRegistrationVisible(!!root.querySelector('[data-testid="register-connect-card"]'));
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  });
  const effectiveFocus = focusPreference && panelSnap.activePanel === 'connect' && showSignalList
    && snap.state === 'connected' && !policy.readOnlyConnect && editIface === null && !registrationVisible
    && snap.interfaces.some(iface => iface.id === expandedIface);
  useEffect(() => {
    if (!effectiveFocus) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isEscapeClaimed(event) || isEditableEvent(event)
        || !keyEventBelongsToViewer(event, viewer.keyboardScope, viewer.keyboardScopeIsPrimary)) return;
      setFocusPreference(false);
      event.preventDefault();
      event.stopPropagation();
    };
    document.addEventListener('keydown', escape, true);
    return () => document.removeEventListener('keydown', escape, true);
  }, [effectiveFocus, viewer]);
  useEffect(() => {
    if (bridgeCache.revealKey) void requestWindow('open', 'connect-bridges', undefined, viewer);
  }, [bridgeCache.revealKey, viewer]);
  const isOpen = panelSnap.activePanel === 'connect';
  useEffect(() => { if (!isOpen) setRegistrationFocusRequest(undefined); }, [isOpen]);

  // Resizable width (hierarchy-browser convention): persisted across sessions and mirrored into
  // the LeftPanelManager so the viewport/ButtonPanel offset follows the dragged edge live.
  const [panelWidth, setPanelWidth] = useState<number>(() => getStoredConnectPanelWidth());
  const handleResize = useCallback((w: number) => {
    setPanelWidth(w);
    try { writeLocalStorage(LS_KEY_CONNECT_PANEL_WIDTH, String(w)); } catch { /* storage unavailable */ }
    lpm.open('connect', w); // same id → just updates the registered width / viewport shift
  }, [lpm]);

  const handleClose = useCallback(() => {
    lpm.close('connect');
  }, [lpm]);

  // Settings, Log and Browse are registered windows of the connect plugin
  // (plan-2578 P4, connect-window-openers); their triggers below are views of
  // `ui.panel.toggle`, the second press of the same trigger (same interface for
  // Browse) closes. No direct path (commands-mcp 2).
  const toggleOptions = (trigger: HTMLElement) => {
    noteConnectOptionsIntent({ section: 'connection', trigger });
    void toggleWindow('connect-options', undefined, viewer);
  };
  const [browseScope, setBrowseScope] = useState<{ interfaceId: string; groupFilter: string } | null>(null);
  const toggleBrowse = (ifaceId: string, groupFilter?: string) => {
    setBrowseScope(groupFilter === undefined ? null : { interfaceId: ifaceId, groupFilter });
    if (groupFilter === undefined) void toggleWindow('connect-browse', ifaceId, viewer);
    else void requestWindow('open', 'connect-browse', ifaceId, viewer);
  };
  const toggleLog = () => { void toggleWindow('connect-log', undefined, viewer); };

  // Interface delete is unrecoverable (it removes the whole signal configuration
  // from the gateway), so it always confirms — naming the interface and payload.
  const handleRemoveInterface = useCallback((iface: ConnectInterface) => {
    const count = interfaceSignalCount(iface);
    setConfirmAction({
      title: `Delete interface '${iface.id}'?`,
      message: `Removes the ${interfaceTypeLabel(iface)} interface${count > 0 ? ` and its ${count} signal${count === 1 ? '' : 's'}` : ''} from the gateway configuration. This can't be undone.`,
      confirmLabel: 'Delete interface',
      onConfirm: async () => {
        ensureConnectCommandsRegistered();
        const base = getOpenDocumentBase();
        const result = await commandRegistry.execute('connect.interfaceRemove',
          { document: base?.kind === 'document' ? base.documentId : undefined, interfaceId: iface.id }, { origin: 'ui', viewer });
        if (!result.ok) throw new Error(result.reason);
        const value = result.value as { partial?: string; reason?: string };
        if (value?.partial) setVariableImportNotice({ severity: 'warning', text: value.reason ?? '' });
      },
    });
  }, [viewer]);

  const toggleExpand = useCallback((id: string) => {
    setExpandedIface(prev => prev === id ? null : id);
  }, []);

  const handleOpenImport = useCallback((targetId: string | null) => {
    if (targetId && snap.interfaces.some(i => i.id === targetId && i.type === 'Festo')) {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.xml,.csv,.tsv,.txt';
      input.onchange = async () => {
        const file = input.files?.[0];
        if (!file) return;
        setVariableImportNotice(null);
        try {
          const result = await importVariableList(targetId, await file.text());
          if (result.warnings.length > 0) {
            setVariableImportNotice({ severity: 'warning', text: `Variable list imported: ${result.count} signals, ${result.warnings.length} warning(s).` });
          }
        } catch (err) {
          setVariableImportNotice({ severity: 'error', text: err instanceof Error ? err.message : 'Variable list import failed.' });
        }
      };
      input.click();
      return;
    }
    setImportTarget(targetId);
    if (snap.interfaces.some(i => i.id === targetId && i.type === 'Udp')) setSewUdpImportOpen(true);
    else setImportOpen(true);
  }, [snap.interfaces]);

  // Enable/disable an interface directly from its card. A disabled interface
  // starts no worker (no broker/PLC connection, no signals), so this toggle is
  // what turns live data on or off per interface.
  const handleSetEnabled = useCallback((id: string, enabled: boolean) => {
    void updateInterface(id, { enabled }).catch((err) => {
      console.error('[ConnectPanel] Failed to toggle interface enabled:', err);
    });
  }, []);

  /**
   * One-click mirror (plan-257): bridge ALL signals of `iface` into a sink of `targetType`.
   * Reuses an existing sink interface of that type when present, otherwise creates one with the
   * gateway catalog's defaults, then appends a `*` mirror rule. Direction-preserving.
   */
  const handleOneClickMirror = useCallback(async (
    iface: ConnectInterface,
    targetType: 'MQTT' | 'SHM',
    // plan-353 F10: supplied by the MQTT prefix popover. SHM passes nothing —
    // the resolver hands the prefix through sink-independently, but only the
    // MQTT worker evaluates it, so offering it for SHM would be a lie.
    topicPrefix = '',
  ) => {
    try {
      const prepared = await creation.create();
      if (!prepared) return;
      let target = snap.interfaces.find(i => i.type === targetType && i.id !== iface.id);
      if (!target) {
        const defaults = getAvailableInterfaceTypes().find(t => t.type === targetType)?.defaults
          ?? CONNECT_INTERFACE_TYPES.find(t => t.type === targetType)?.defaults
          ?? {};
        const result = await creation.create({ destination: prepared.destination, interface: {
          id: nextInterfaceId(targetType),
          type: targetType,
          enabled: true,
          ...defaults,
        } as Omit<ConnectInterface, 'id' | 'signals'> & { id?: string } });
        if (!result?.interface) return;
        target = result.interface;
      }
      const current = bridges.mirrors ?? (await fetchMirrors());
      if (current.some(m => m.sourceInterfaceId === iface.id && m.targetInterfaceId === target!.id)) {
        bridges.setError(`Mirror ${iface.id} → ${target.id} already exists.`);
        return;
      }
      await bridges.saveMirrors([...current, {
        enabled: true,
        sourceInterfaceId: iface.id,
        targetInterfaceId: target.id,
        signalPattern: '*',
        topicPrefix: targetType === 'MQTT' ? topicPrefix : '',
      }]);
    } catch (err) {
      bridges.setError(err instanceof Error ? err.message : 'Failed to create mirror.');
    }
  }, [snap.interfaces, bridges]);

  // Stable bridge-dialog opener (plan-344 Phase 3.3). Inline as
  // `(name) => setMappingDialog(...)` this got a fresh identity on every
  // ConnectPanel render, which propagated down as a changed `onBridge` prop and
  // made `React.memo` fail for EVERY visible signal row.
  const handleBridgeSignalByName = useCallback(
    (name: string) => setMappingDialog({ sourceSignal: name }),
    [],
  );

  // No status poll here. Since plan-562 the ONE owner is `ConnectStatusPoll` in
  // connect-plugin.tsx: the write-gate overlay and the no-data notice need the
  // same counters while this panel is CLOSED, so an `isOpen`-gated poll (plan-344
  // Phase 3.4) could no longer be the only source. The panel is now purely a
  // reader of `snap.interfaceStatus`, which costs it no request at all.

  // Another surface asked for an interface's Edit dialog (the "Writes blocked"
  // chip, the overlay's "Update CONNECT" route). Honour it once, then clear the
  // request so reopening the panel later does not replay it.
  useEffect(() => {
    if (!snap.editInterfaceId) return;
    const target = snap.interfaces.find(i => i.id === snap.editInterfaceId);
    requestConnectInterfaceEdit(null);
    if (!target) return;
    setExpandedIface(target.id);
    setEditIface(target);
  }, [snap.editInterfaceId, snap.interfaces]);

  // While the gateway is unreachable no store updates arrive, so tick locally
  // every second to keep the "last response Xs ago" age counting up. Same
  // `isOpen` gate: the age line is not on screen while the panel is closed.
  const unreachable = snap.state === 'connected' && snap.gatewayUnreachable;
  const [, setAgeTick] = useState(0);
  useEffect(() => {
    if (!isOpen || !unreachable) return;
    const id = window.setInterval(() => setAgeTick((t) => t + 1), 1000);
    return () => window.clearInterval(id);
  }, [isOpen, unreachable]);

  useLayoutEffect(() => { markConnectPanelCommitted(); }, []);

  if (!isOpen || !showSignalList) return null;

  if (policy.readOnlyConnect) return (
    <LeftPanel title="Signals" onClose={handleClose} registeredWindow={CONNECT_WINDOW} width={panelWidth}>
      <Box sx={{ overflowY: 'auto' }}>
        {snap.interfaces.map(iface => <Box key={iface.id}>
          <Typography>{iface.id}</Typography>
          {interfaceSignals(iface).map((sig, index) =>
            <ReadOnlySignalValue key={`:${index}`} name={sig.name} viewer={viewer} />)}
        </Box>)}
      </Box>
    </LeftPanel>
  );

  const isConnected = snap.state === 'connected';
  const gatewaySetupNeeded = snap.state === 'error'
    && (snap.errorKind === 'unreachable' || snap.errorKind === 'timeout');
  const errorNeedsDownloads = snap.errorKind !== 'refused-origin'
    && snap.errorKind !== 'lna-blocked' && snap.errorKind !== 'lna-undecided';
  // No gateway has ever answered — show the acquisition opener instead of an
  // error: this is the CONNECT funnel surface (download + what it enables).
  const showOpener = snap.state === 'disconnected' || gatewaySetupNeeded
    || (snap.state === 'error' && snap.errorKind === 'lna-undecided');
  const status = statusDisplay(snap.state, unreachable, gatewaySetupNeeded);

  // Settings warning: any problem behind the gear — license
  // missing/degraded/pending, or historian enabled but not actually recording
  // (silent data loss).
  const licPresentation = licenseSnap.status ? deriveLicensePresentation(licenseSnap.status) : null;
  const registrationPresentation = deriveRegisterConnectPresentation(licenseSnap.status);
  const licenseAttention = licPresentation?.kind === 'warning' || licPresentation?.kind === 'pending';
  const historianProblem = isConnected
    && historianSnap.status?.enabled === true
    && !historianSnap.status.connected;
  const settingsProblem = licenseAttention || historianProblem;
  const settingsProblemHint = [
    licenseAttention ? 'license needs attention' : null,
    historianProblem ? 'historian not recording' : null,
  ].filter(Boolean).join(', ');
  const hasStatusContent = !isConnected || !!unreachable || historianProblem
    || (licenseAttention && !registrationPresentation.showCard)
    || (!!snap.errorMessage && !gatewaySetupNeeded) || showOpener;

  return (
    <>{creation.dialog}<LeftPanel
      title="CONNECT"
      toolbar={
        <Box sx={{ display: 'flex', alignItems: 'center', flex: 1, minWidth: 0, gap: 0.5 }}>
        <ConnectStatusLine state={snap.state} unreachable={!!unreachable} setupNeeded={gatewaySetupNeeded} url={snap.serverUrl}
          summary={fileStatus.path ? 'Project configuration' : 'CONNECT gateway only'}>
          <Typography sx={{ fontSize: FS.label }}>Configuration: {fileStatus.path ?? 'CONNECT gateway only'}</Typography>
          {snap.activeProfile && <Typography sx={{ fontSize: FS.label }}>Profile: {snap.activeProfile}</Typography>}
          {snap.serverVersion && <Typography sx={{ fontSize: FS.label }}>Version: {snap.serverVersion}</Typography>}
        </ConnectStatusLine>
        <Tooltip title={settingsProblem
          ? `CONNECT settings — ${settingsProblemHint}`
          : 'CONNECT settings — connection, performance, license, profiles, historian, diagnostics'}
        >
          <IconButton
            size="small"
            aria-label={settingsProblem ? `CONNECT settings (${settingsProblemHint})` : 'CONNECT settings'}
            aria-pressed={optionsOpen}
            aria-haspopup="menu" aria-expanded={!!densityAnchor}
            onClick={event => setDensityAnchor(event.currentTarget)}
            sx={{ color: INK_MID, flexShrink: 0, p: 0.5,
              '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' } }}
          >
            <Settings sx={{ fontSize: ICON_SIZE.md }} />
            {settingsProblem && <WarningAmber sx={{ fontSize: ICON_SIZE.sm, color: ISA_AMBER }} />}
          </IconButton>
        </Tooltip>
        <Menu anchorEl={densityAnchor} open={!!densityAnchor} onClose={() => setDensityAnchor(null)}>
          <MenuItem onClick={() => { const trigger = densityAnchor; setDensityAnchor(null); if (trigger) toggleOptions(trigger); }}>CONNECT settings</MenuItem>
          {(['auto', 'on', 'off'] as const).map(value => <MenuItem key={value} selected={compactOverride === value}
            onClick={() => { setCompactOverride(value); setDensityAnchor(null); }}>Compact: {value}</MenuItem>)}
        </Menu></Box>
      }
      headerStatus={isConnected && !unreachable ? <>
        <Suspense fallback={null}><ConnectPerformanceSummary viewer={viewer} onOpen={openOptions} /></Suspense>
        <ConnectUpdateNotice compact onOpenSettings={trigger => openOptions('connection', trigger)} />
      </> : undefined}
      onClose={handleClose}
      registeredWindow={CONNECT_WINDOW}
      width={panelWidth}
      headerSx={{
        px: CONNECT_PANEL_EDGE,
        ...(compact ? { py: 0.25, '& [data-window-status-line] .MuiButton-root': { lineHeight: 1.4 } } : {}),
        // Keep the shared WindowHeader title fixed; only the connection status shrinks.
        '& > [data-window-title]': { flex: '0 0 auto', '& > .MuiTypography-root': { flexShrink: 0 } },
      }}
      resizable
      minWidth={CONNECT_PANEL_MIN_WIDTH}
      maxWidth={CONNECT_PANEL_MAX_WIDTH}
      onResize={handleResize}
      footer={isConnected && !effectiveFocus ? (
        // Bridges keeps its text width; Log fills only the remaining space so
        // flex shrinking cannot move the Bridges label off the shared left edge.
        <Box sx={{ px: CONNECT_PANEL_EDGE, display: 'flex', alignItems: 'center', flexWrap: 'nowrap', whiteSpace: 'nowrap' }}>
        {bridgesUnavailableReason === null && <Button size="small" aria-pressed={bridgesOpen}
          sx={{ minWidth: 0, flexShrink: 0, px: 0.75, ml: -0.75, fontSize: FS.label, textTransform: 'none', color: bridgesOpen ? ACCENT : INK_MID, py: 0.5 }}
          onClick={() => { void toggleWindow('connect-bridges', undefined, viewer); }}><span>Bridges ({(bridges.mirrors?.length ?? 0) + (bridges.mappings?.length ?? 0)})</span></Button>}
        <Button
          size="small"
          variant="text"
          endIcon={<Article sx={{ fontSize: ICON_SIZE.sm }} />}
          aria-pressed={logOpen}
          onClick={toggleLog}
          sx={{ minWidth: 0, flex: 1, px: 0.75, ml: bridgesUnavailableReason === null ? 0 : -0.75, justifyContent: 'flex-start', fontSize: FS.label, textTransform: 'none', py: 0.5, color: logOpen ? ACCENT : INK_MID }}
        >
          Log
        </Button>
        <SignalBudgetIndicator status={licenseSnap.status} />
        </Box>
      ) : undefined}
    >
      <Box ref={contentRoot} data-testid="connect-panel-content" sx={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        {snap.serverUrl && licenseSnap.status && <Box sx={{ px: CONNECT_PANEL_EDGE, py: 1, flexShrink: 0, '&:empty': { display: 'none' } }}>
          <RegisterConnectCard key={snap.serverUrl} serverUrl={snap.serverUrl} focusRequest={registrationFocusRequest} />
        </Box>}
        <ConnectWriteDropNotice />
        <Suspense fallback={null}><ConnectWriteSeatNotice viewer={viewer} /></Suspense>
        <Box sx={{ display: showFileStatus ? 'block' : 'none', px: CONNECT_PANEL_EDGE, pt: 1, flexShrink: 0 }}>
          <ConnectFileSection viewer={viewer} compact={compact || effectiveFocus} />
        </Box>
        {/* ── Section 1: Status line (operations view) ──
            Connection setup, license, profiles and historian live in the
            CONNECT Settings floating window behind the gear. The tab shows
            a neutral status line; problems retain a warning icon and colour. */}
        <Box sx={{ ...(hasStatusContent ? { px: CONNECT_PANEL_EDGE, pb: compact ? 0 : 1, pt: compact ? 0 : showFileStatus ? 0.5 : 1 } : { p: 0 }), flexShrink: 0, minWidth: 0 }}>
          {/* Status line — problems have an icon and label (never color alone).
              The last-response age appears only when it carries information (gateway lost). */}
          <Box sx={{ display: isConnected && !unreachable ? 'none' : 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.5, minWidth: 0 }}>
            {status.warn && <WarningAmber sx={{ fontSize: ICON_SIZE.sm, color: status.color, flexShrink: 0 }} />}
            <Typography sx={{ fontSize: FS.body, color: status.color }}>
              {status.label}
            </Typography>
            {unreachable && snap.lastStatusUpdate > 0 && (
              <Typography sx={{ fontSize: FS.label, color: status.color, fontFamily: MONO, overflowWrap: 'anywhere' }}>
                · last response {statusAge(snap.lastStatusUpdate, Date.now())} ago
              </Typography>
            )}
            <Box sx={{ flex: 1 }} />
            {!isConnected && snap.state !== 'connecting' && (
              <Button
                size="small"
                // In the opener the panel's one primary action is Download —
                // Connect steps back to outlined until a gateway exists.
                variant={showOpener ? 'outlined' : 'contained'}
                onClick={event => openOptions('connection', event.currentTarget)}
                sx={{ fontSize: FS.label, textTransform: 'none', flexShrink: 0 }}
              >
                Connect...
              </Button>
            )}
          </Box>
          {isConnected && licenseAttention && !registrationPresentation.showCard && (
            <Button size="small" variant="text" onClick={event => openOptions('connection', event.currentTarget)}
              startIcon={<WarningAmber sx={{ fontSize: ICON_SIZE.sm }} />}
              sx={{ minWidth: 0, maxWidth: '100%', px: 0, fontSize: FS.body, color: ISA_AMBER,
                textTransform: 'none', textAlign: 'left', whiteSpace: 'normal', overflowWrap: 'anywhere',
                '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' } }}>
              {licPresentation?.label}
            </Button>
          )}
          {/* Historian fault line — recording is enabled but nothing is being
              written (silent data loss). Operational truth, so it lives in the
              tab, not only inside the settings window. */}
          {historianProblem && (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 0.25, minWidth: 0 }}>
              <WarningAmber sx={{ fontSize: ICON_SIZE.sm, color: ISA_RED, flexShrink: 0 }} />
              <Typography sx={{ fontSize: FS.micro, color: ISA_RED, lineHeight: 1.4, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                title={historianSnap.status?.authError
                  ? 'Historian not recording - auth error, check the InfluxDB token'
                  : `Historian not recording - ${historianSnap.status?.disabledReason ?? 'InfluxDB unreachable'}`}
              >
                Historian not recording - {historianSnap.status?.authError
                  ? 'auth error, check token'
                  : historianSnap.status?.disabledReason ?? 'InfluxDB unreachable'}
              </Typography>
              <Button
                size="small"
                variant="text"
                onClick={event => openOptions('connection', event.currentTarget)}
                sx={{ minWidth: 0, p: 0, fontSize: FS.micro, textTransform: 'none', flexShrink: 0 }}
              >
                Fix...
              </Button>
            </Box>
          )}
          {unreachable && (
            <Box sx={{ mt: 0.25 }}>
              <Typography sx={{ fontSize: FS.micro, color: 'text.secondary', lineHeight: 1.5 }}>
                The CONNECT gateway stopped responding - interface states are unknown.
                Reconnects automatically as soon as it is back.
              </Typography>
              <ConnectDownloadLinks />
            </Box>
          )}
          {snap.errorMessage && !gatewaySetupNeeded && (
            <Box sx={{ mt: 0.25 }}>
              <Typography sx={{ fontSize: FS.label, color: ISA_RED, lineHeight: 1.5 }}>
                {snap.errorMessage}
              </Typography>
              {snap.errorKind === 'refused-origin' && (
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <Button size="small" onClick={copyOrigin} startIcon={originCopyState === 'copied' ? <Check /> : <ContentCopy />}>
                    {originCopyState === 'copied' ? 'Copied' : originCopyState === 'failed' ? 'Copy failed' : 'Copy origin'}
                  </Button>
                  {originCopyState === 'failed' && (
                    <Typography component="span" role="status" sx={{ fontFamily: MONO, fontSize: FS.label, userSelect: 'text' }}>
                      {location.origin}
                    </Typography>
                  )}
                </Box>
              )}
              {errorNeedsDownloads && <ConnectDownloadLinks />}
              {/* No gateway reached: say what CONNECT is for, not only that it failed. */}
              {errorNeedsDownloads && !isConnected && !unreachable && (
                <>
                  <Divider sx={{ borderColor: DIVIDER, my: 1 }} />
                  <ConnectCapabilities heading />
                </>
              )}
            </Box>
          )}
          {showOpener && (
            <ConnectOpener failedUrl={gatewaySetupNeeded ? snap.serverUrl : null} />
          )}
        </Box>

        <Divider sx={{ borderColor: DIVIDER }} />

        {/* ── Section 2: Interface List ── */}
        {isConnected && (
          <Box sx={{ px: CONNECT_PANEL_EDGE, py: compact ? 0 : 1, flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <Box sx={{ display: effectiveFocus ? 'none' : 'flex', alignItems: 'center', flexWrap: compact ? 'nowrap' : 'wrap', gap: 0.5, mb: compact ? 0.25 : 0.5, flexShrink: 0 }}>
              <Typography sx={{ fontSize: FS.label, color: 'text.secondary', flex: 1 }}>
                Interfaces ({snap.interfaces.length})
              </Typography>
            </Box>

            {configNotice.pending && (
              <Alert
                severity="info"
                variant="outlined"
                data-testid="connect-config-changed-notice"
                sx={{ fontSize: FS.label, mb: 0.5, py: 0, flexShrink: 0, '& .MuiAlert-message': { py: 0.5 } }}
                action={(
                  <Button
                    size="small"
                    color="inherit"
                    data-testid="connect-config-reload"
                    onClick={() => applyHeldConnectConfig()}
                    sx={{ fontSize: FS.label, textTransform: 'none' }}
                  >
                    Reload
                  </Button>
                )}
              >
                Configuration changed elsewhere
              </Alert>
            )}

            {snap.interfaces.length === 0 && (
              <Typography sx={{ fontSize: FS.label, color: INK_LOW, textAlign: 'center', py: 2 }}>
                No interfaces configured.
              </Typography>
            )}

            {/* Values are streamed per MODEL, the REST connection is not. Without that stream an
                interface sits at "Connected" — gateway happily reading the PLC — while every signal
                chip below stays blank, and nothing on screen said why. */}
            {snap.interfaces.length > 0 && streamBlock !== null && (
              <Typography sx={{ fontSize: FS.micro, color: ISA_AMBER, lineHeight: 1.45, px: 0, pb: 0.75 }}>
                {streamBlock === 'no-model'
                  ? 'No model loaded — signal values are not streamed. Interfaces stay connected and the gateway keeps reading the PLC; open a project or model to see live values.'
                  : 'This model was loaded from a shared link — live signal values are not streamed for untrusted models. Open it from a project to see live values.'}
              </Typography>
            )}

            <Box
              className={RV_SCROLL_CLASS}
              sx={{
                flex: 1, minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column',
                ...(compact ? { '& > .rv-add-action-row': { py: 0 } } : {}),
              }}
            >
              {snap.interfaces.map((iface) => {
                const expanded = expandedIface === iface.id;
                const showSignals = expanded;
                return (
                  <Box
                    key={iface.id}
                    // The expanded interface fills the rest of the panel height (grow AND shrink,
                    // no fixed cap), so its signal list scrolls only inside that space and
                    // reaches the bottom edge. minHeight keeps the list usable in short windows
                    // (the outer container then scrolls); overflow:hidden is load-bearing so
                    // the list clips instead of painting over following interfaces.
                    sx={showSignals ? { ...EXPANDED_IFACE_SX, ...((compact || effectiveFocus) ? { minHeight: 0 } : {}) } : { flexShrink: 0 }}
                  >
                    <Box sx={{ flexShrink: 0 }}>
                      <InterfaceCard
                        dense={compact || effectiveFocus}
                        focusHidden={effectiveFocus}
                        mappingInSignalList={showSignals}
                        iface={iface}
                        writeHealth={snap.interfaceStatus[iface.id]?.writeHealth}
                        details={unreachable ? undefined : snap.interfaceStatus[iface.id]?.details}
                        status={unreachable ? undefined : snap.interfaceStatus[iface.id]?.status}
                        statusError={unreachable
                          ? 'Gateway unreachable — worker status unknown'
                          : snap.interfaceStatus[iface.id]?.error}
                        signalIssues={unreachable ? undefined : snap.interfaceStatus[iface.id]?.signalIssues}
                        overLimitSignals={licenseSnap.status?.overLimitSignals ?? EMPTY_SIGNAL_NAMES}
                        licenseLimit={licenseSnap.status?.maxSignals ?? null}
                        expanded={expanded}
                        onToggle={() => toggleExpand(iface.id)}
                        onSetEnabled={(en) => handleSetEnabled(iface.id, en)}
                        onBrowse={() => toggleBrowse(iface.id)}
                        onImport={() => handleOpenImport(iface.id)}
                        onEdit={() => setEditIface(iface)}
                        onDelete={() => handleRemoveInterface(iface)}
                        writesBlocked={iface.allowWebToPlc !== true
                          && isWriteGateReadOnly(snap.serverUrl, iface.id)}
                        onMirror={bridges.supported
                          ? (t, prefix) => void handleOneClickMirror(iface, t, prefix)
                          : undefined}
                        mirrorRole={mirrorRoleFor(iface.id, bridges.mirrors)}
                      />
                    </Box>
                    {/* Signals shown inline whenever the interface is expanded — tree grows to fill space */}
                    {showSignals && (
                      <SignalListView
                        compact={compact || effectiveFocus}
                        focus={effectiveFocus}
                        onToggleFocus={toggleFocus}
                        iface={iface}
                        overLimitSignals={licenseSnap.status?.overLimitSignals ?? EMPTY_SIGNAL_NAMES}
                        onBridgeSignal={bridges.supported ? handleBridgeSignalByName : undefined}
                        onBrowse={groupFilter => toggleBrowse(iface.id, groupFilter)}
                        loading={snap.discoveryLoading && snap.activeInterfaceId === iface.id}
                        onImport={() => handleOpenImport(iface.id)}
                      />
                    )}

                  </Box>
                );
              })}
              <AddActionButton label="Add interface" align="center"
                variant={snap.interfaces.length === 0 ? 'primary' : 'outline'}
                onClick={() => setAddDialogOpen(true)}
                disabled={!!connectMutationRefusal()} disabledReason={connectMutationRefusal() ?? undefined}
                data-testid="connect-add-interface" />
            </Box>

            {/* ── Bridges (mirrors & 1:1 mappings, plan-257) ── */}

          </Box>
        )}

      </Box>

      {/* ── Add Mapping (signal bridge) Dialog ── */}
            {bridgesUnavailableReason === null && (
              <BridgesWindow
                open={bridgesOpen}
                onClose={() => { void requestWindowClose('connect-bridges', undefined, viewer); }}
                interfaces={snap.interfaces}
                bridges={bridges}
                onAddMapping={() => setMappingDialog({ sourceSignal: '' })}
                onEditMapping={(m) => setMappingDialog({ sourceSignal: m.sourceSignal, initial: m })}
              />
            )}
      {mappingDialog && (
        <AddMappingDialog
          open
          sourceSignal={mappingDialog.sourceSignal}
          initial={mappingDialog.initial}
          conversionSupported={snap.mappingConversion === true}
          interfaces={snap.interfaces}
          bridges={bridges}
          onClose={() => setMappingDialog(null)}
        />
      )}

      {/* ── Add Interface Dialog ── */}
      <AddInterfaceDialog
        open={addDialogOpen}
        onClose={() => setAddDialogOpen(false)}
        onCreated={(created) => {
          // Visible continuation: expand the fresh card and open Import (UDP) or Edit,
          // so adding never ends in a silent "nothing happened".
          setExpandedIface(created.id);
          if (isSparkplugInterface(created)) {
            toggleBrowse(created.id);
          } else if (created.type === 'Udp' && created.udp?.framing !== 'CodesysNvl') {
            setImportTarget(created.id);
            setSewUdpImportOpen(true);
          } else setEditIface(created);
        }}
      />

      {/* ── Destructive-action confirmation (interface delete) ── */}
      <ConfirmActionDialog action={confirmAction} onClose={() => setConfirmAction(null)} />

      {/* ── Edit Interface Dialog ── */}
      {editIface && (
        <EditInterfaceDialog
          iface={editIface}
          open={!!editIface}
          onClose={() => setEditIface(null)}
        />
      )}

      {/* ── Import S7 Tag Table Dialog ── */}
      <ImportTagTableDialog
        open={importOpen}
        interfaces={snap.interfaces}
        initialTargetId={importTarget}
        onClose={() => setImportOpen(false)}
      />

      {/* ── SEW UDP symbol-table import ── */}
      <SewUdpImportDialog
        open={sewUdpImportOpen}
        interfaces={snap.interfaces}
        targetInterfaceId={importTarget}
        onClose={() => setSewUdpImportOpen(false)}
      />

      {/* ── CONNECT Settings (connection, license, profiles, historian) ── */}
      <ConnectOptionsWindow
        open={optionsOpen}
        section={optionsWindow.section}
        openRequest={optionsWindow.request}
        activate={optionsWindow.activate}
        returnFocus={optionsWindow.trigger}
        viewer={viewer}
        onClose={() => { void requestWindowClose('connect-options', undefined, viewer); }}
        onProfileSwitched={() => void bridges.reload()}
      />

      {/* ── Log Window ── */}
      <ConnectLogDialog open={logOpen} onClose={() => { void requestWindowClose('connect-log', undefined, viewer); }} />

      {/* ── Browse Window (discovery + add to signals) ── */}
      <BrowseWindow open={!!snap.activeInterfaceId}
        initialGroupFilter={browseScope?.interfaceId === snap.activeInterfaceId ? browseScope.groupFilter : undefined}
        onClose={() => { setActiveInterface(null); setBrowseScope(null); }} />
      <Snackbar open={variableImportNotice !== null} autoHideDuration={6000} onClose={() => setVariableImportNotice(null)}>
        <Alert severity={variableImportNotice?.severity} variant="filled" onClose={() => setVariableImportNotice(null)}>
          {variableImportNotice?.text}
        </Alert>
      </Snackbar>
    </LeftPanel></>
  );
}
