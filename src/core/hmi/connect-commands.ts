// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * connect-commands — CONNECT write-gate actions as COMMANDS (plan-562,
 * plan-499 pattern).
 *
 * "Allow writes", "Read only, don't ask again" and "Open CONNECT log" are each
 * offered from more than one place (the write-gate overlay, the no-data notice,
 * the interface card, the panel footer), so each of them is ONE command and every
 * surface is a view of it. Write-seat takeover also declares an MCP mirror and is
 * reached through web_execute. It is destructive so CONNECT's
 * session policy asks the user before an agent can take the seat.
 * It moves the seat to this browser tab; the previous holder becomes read-only
 * and is notified. Agents must use it only when the user asked for it.
 * This runtime action adds no history or macro step.
 *
 * They are registered eagerly (`eagerImpl`): the implementations sit in this
 * module already, so a click dispatches in the caller's tick like the direct
 * call it replaced.
 */

import { needsTermsForAction, requireTermsForAction, TERMS_REFUSAL } from './usage-gate';
import {
  commandRegistry,
  CommandError,
  CommandRegistry,
  type CommandDescriptor,
  type CommandEnabled,
  type CommandImpl,
  type CommandMcpMirror,
} from './rv-command-registry';
import {
  withOpContext,
  getConnectSnapshot,
  requestConnectInterfaceEdit,
  setConnectLogOpen,
  requestConnectPanelSection,
  clearConnectOptionsRequest,
} from './connect-state';
import { fetchLicenseStatus } from './license-store';
import type { SetAllowWebToPlcResult } from './connect-types';
import { markWriteGateReadOnly } from './connect-write-gate-store';
import { connectWriteSeatHoldMessage, getConnectWriteSeat, requestWriteSeatTakeover } from './connect-write-seat';
import { connectLeaseHeldElsewhere, getConnectLease } from './connect-document-lease';
import { getStoredConnectPanelWidth } from './layout-constants';

/** Command ids — imported by the views instead of being spelled out twice. */
export const CONNECT_CONFIG_LOAD_COMMAND = 'connect.configLoad';
export const CONNECT_INTERFACE_CREATE_COMMAND = 'connect.interfaceCreate';
export const CONNECT_ALLOW_WRITES_COMMAND = 'connect.allowWrites';
export const CONNECT_READ_ONLY_COMMAND = 'connect.readOnly';
export const CONNECT_OPEN_PANEL_COMMAND = 'connect.openPanel';
export interface ConnectOpenPanelArgs { section?: 'license' | 'register' | null; activate?: boolean }
// The command registry uses primitive wire schemas; allowed string values are validated by enabled().
export const CONNECT_OPEN_PANEL_ARGS_SCHEMA = { section: 'string', activate: 'boolean' } as const;
export const CONNECT_OPEN_LOG_COMMAND = 'connect.openLog';
export const CONNECT_WRITE_SEAT_TAKEOVER_COMMAND = 'connect.writeSeatTakeover';
export const CONNECT_PERFORMANCE_SET_COMMAND = 'connect.performance.set';

export interface ConnectWriteSeatTakeoverArgs { projectId?: string | null; documentId?: string }
const writeSeatTakeover: CommandImpl<ConnectWriteSeatTakeoverArgs, unknown> = {
  enabled: () => {
    const seat = getConnectWriteSeat();
    // Without write seats the same CONNECT message transfers the document lease (ActiveDocumentLease.TransferAsync).
    if (!seat.supported) return connectLeaseHeldElsewhere() ? true : { reason: 'This CONNECT does not support write seats.' };
    return seat.mine ? { reason: 'This session already holds the write seat.' } : true;
  },
  run: async (_ctx, args) => {
    // Default to the document this tab wants, so the takeover never switches CONNECT to another model.
    const document = getConnectLease().document;
    const target = args.documentId || !document ? args : { projectId: document.projectId, documentId: document.documentId };
    const result = await requestWriteSeatTakeover(target);
    if (!result.ok) throw new Error(result.reason === 'hold'
      ? connectWriteSeatHoldMessage(result.takenOverAgoMs ?? 0, result.retryAfterMs ?? 0)
      : `CONNECT could not take over the write seat (${result.reason ?? 'unknown'}).`);
    return result;
  },
};

export interface ConnectInterfaceArgs {
  interfaceId?: string;
}

/** Shared availability rule: an action on an interface needs that interface. */
function requireInterfaceId(args: ConnectInterfaceArgs): CommandEnabled {
  const id = typeof args?.interfaceId === 'string' ? args.interfaceId.trim() : '';
  return id ? true : { reason: 'No interface selected.' };
}

/**
 * Open the write gate of one interface.
 *
 * The revision comes from the status snapshot the user is LOOKING at, never from
 * a fresh read: the whole point of the comparison is that the gateway refuses the
 * flip when the interface moved since the sentence on screen was written. A
 * snapshot without a revision means a CONNECT too old for the endpoint, which is
 * reported as `unsupported` without sending a request that could only fail.
 */
const allowWrites: CommandImpl<ConnectInterfaceArgs, SetAllowWebToPlcResult> = {
  enabled: (_ctx, args) => requireInterfaceId(args),
  run: async (_ctx, args): Promise<SetAllowWebToPlcResult> => {
    const id = String(args.interfaceId);
    const revision = getConnectSnapshot().interfaceStatus[id]?.configRevision;
    if (!revision) return { kind: 'unsupported' };
    const result = await withOpContext(() => import('./connect-signal-ops'), ops => ops.setAllowWebToPlc(id, revision, true));
    // A rejected flip and a vanished interface both leave the overlay showing a
    // stale truth — re-read the status so whatever it says next is current.
    if (result.kind === 'changed' || result.kind === 'gone') await (await import('./connect-config-ops')).fetchStatus();
    return result;
  },
};

/** Remember "this interface stays read-only" for this gateway and interface. */
const readOnly: CommandImpl<ConnectInterfaceArgs, { interfaceId: string }> = {
  enabled: (_ctx, args) => requireInterfaceId(args),
  run: (_ctx, args) => {
    const id = String(args.interfaceId);
    markWriteGateReadOnly(getConnectSnapshot().serverUrl, id);
    return { interfaceId: id };
  },
};

/** Open the CONNECT panel without changing its log state. */
const openPanel: CommandImpl<ConnectOpenPanelArgs, { opened: true }> = {
  enabled: (_ctx, args) => args?.section == null || args.section === 'license' || args.section === 'register'
    ? true : { reason: 'Unknown CONNECT settings section.' },
  run: async (ctx, args) => {
    if (args?.section === 'license' || args?.section === 'register') {
      if (needsTermsForAction() && !await requireTermsForAction('Open CONNECT registration')) throw new CommandError(TERMS_REFUSAL, undefined, 'disabled');
      if (!ctx.viewer.leftPanelManager) {
        clearConnectOptionsRequest();
        throw new CommandError('CONNECT panel is unavailable.', undefined, 'disabled');
      }
      requestConnectPanelSection(args.section, args.activate);
      void fetchLicenseStatus(getConnectSnapshot().serverUrl);
    }
    ctx.viewer.leftPanelManager?.open('connect', getStoredConnectPanelWidth());
    return { opened: true };
  },
};

/**
 * Open the CONNECT log.
 *
 * Two steps, one command: the log dialog only renders inside an OPEN CONNECT
 * panel, so an "Open log" that merely set the flag would do nothing visible when
 * pressed from a notice over the 3D view — which is precisely where the no-data
 * notice offers it.
 */
const openLog: CommandImpl<Record<string, never>, { opened: true }> = {
  enabled: () => true,
  run: (ctx) => {
    ctx.viewer.leftPanelManager?.open('connect', getStoredConnectPanelWidth());
    setConnectLogOpen(true);
    return { opened: true };
  },
};

/** Open the Edit dialog of one interface (the way back from a "Read only"). */
export function openConnectInterfaceEdit(
  viewer: { leftPanelManager?: { open(id: string, width: number): void } },
  interfaceId: string,
): void {
  viewer.leftPanelManager?.open('connect', getStoredConnectPanelWidth());
  requestConnectInterfaceEdit(interfaceId);
}

interface Spec {
  id: string;
  label: string;
  argsSchema: Readonly<Record<string, 'string' | 'number' | 'boolean'>>;
  impl: CommandImpl<never, unknown>;
  destructive?: boolean;
  macro?: false;
  mcp?: CommandMcpMirror;
}

const SPECS: readonly Spec[] = [
  { id: CONNECT_OPEN_PANEL_COMMAND, label: 'Open CONNECT panel', argsSchema: CONNECT_OPEN_PANEL_ARGS_SCHEMA, macro: false,
    impl: openPanel as unknown as CommandImpl<never, unknown> },
  {
    id: CONNECT_WRITE_SEAT_TAKEOVER_COMMAND,
    destructive: true,
    macro: false,
    label: 'Take over write seat',
    argsSchema: { projectId: 'string', documentId: 'string' },
    mcp: {
      tool: 'web_connect_write_seat_takeover',
      params: [
        { name: 'projectId', type: 'string', required: false },
        { name: 'documentId', type: 'string', required: false },
      ],
    },
    impl: writeSeatTakeover as unknown as CommandImpl<never, unknown>,
  },
  {
    id: CONNECT_ALLOW_WRITES_COMMAND,
    label: 'Allow writes',
    argsSchema: { interfaceId: 'string' },
    impl: allowWrites as unknown as CommandImpl<never, unknown>,
  },
  {
    id: CONNECT_READ_ONLY_COMMAND,
    label: "Read only, don't ask again",
    argsSchema: { interfaceId: 'string' },
    impl: readOnly as unknown as CommandImpl<never, unknown>,
  },
  {
    id: CONNECT_OPEN_LOG_COMMAND,
    label: 'Open CONNECT log',
    argsSchema: {},
    impl: openLog as unknown as CommandImpl<never, unknown>,
  },
];

/** Every CONNECT command id (preload, tests). */
export const CONNECT_COMMAND_IDS: readonly string[] = [...SPECS.map((s) => s.id), CONNECT_CONFIG_LOAD_COMMAND, CONNECT_INTERFACE_CREATE_COMMAND, 'connect.nvlImport', 'connect.nvlExport', CONNECT_PERFORMANCE_SET_COMMAND, 'connect.loopProbe.run', 'connect.loopProbe.status', 'connect.interfaceRemove', 'connect.interfaceReconnect', 'connect.interfaceResyncWrites'];

// plan-2284: MCP-reachable, destructive, lazy impl, no history step.
const configLoad = (): CommandDescriptor<never, unknown> => ({
  id: CONNECT_CONFIG_LOAD_COMMAND, label: 'Load CONNECT configuration file',
  readOnly: false, destructive: true, scope: 'none', available: true, unavailableReason: 'Not available',
  timeoutMs: 60_000, argsSchema: { document: 'string', action: 'string', fileRevision: 'string', gatewayRevision: 'string' },
  impl: () => import('./connect-file-sync').then(m => m.connectConfigLoadImpl as CommandImpl<never, unknown>),
});

// plan-2359: runtime action, lazy impl, no macro line.
const performanceSet = (): CommandDescriptor<never, unknown> => ({
  id: CONNECT_PERFORMANCE_SET_COMMAND, label: 'Set CONNECT performance',
  readOnly: false, macro: false, scope: 'none', available: true, unavailableReason: 'Not available',
  argsSchema: { performance: 'string' },
  impl: () => import('./connect-performance-command').then(m => m.connectPerformanceSetImpl as CommandImpl<never, unknown>),
});

/** Build the descriptors (testable seam: no registry side effect). */
export function createConnectCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  return [...SPECS.map((s): CommandDescriptor<never, unknown> => ({
    id: s.id,
    label: s.label,
    readOnly: false,
    destructive: s.destructive,
    macro: s.macro,
    mcp: s.mcp,
    scope: 'none',
    available: true,
    unavailableReason: 'Not available',
    argsSchema: s.argsSchema,
    eagerImpl: s.impl,
    impl: () => Promise.resolve(s.impl),
  })), configLoad(), performanceSet(), {
    id: 'connect.viewerService.set', label: 'Set headless mode', toolClass: 'edit',
    readOnly: false, macro: false, scope: 'none', available: true, unavailableReason: 'Not available',
    argsSchema: { action: 'string', project: 'string', document: 'string', performance: 'string', trustProjectCode: 'boolean' },
    impl: () => import('./connect-viewer-service-command').then(m => m.connectViewerServiceSetImpl as CommandImpl<never, unknown>),
  }, {
    id: 'connect.loopProbe.run', label: 'Measure response time', toolClass: 'signal',
    readOnly: false, macro: false, scope: 'none', available: true, unavailableReason: 'Not available',
    argsSchema: { outSignal: 'string', inSignal: 'string', samples: 'number', pauseMs: 'number', timeoutMs: 'number' },
    impl: () => import('./connect-loop-probe').then(m => m.loopProbeRunImpl as CommandImpl<never, unknown>),
  }, {
    id: 'connect.loopProbe.status', label: 'Response time status',
    readOnly: true, macro: false, scope: 'none', available: true, unavailableReason: 'Not available',
    argsSchema: {},
    impl: () => import('./connect-loop-probe').then(m => m.loopProbeStatusImpl as CommandImpl<never, unknown>),
  }, {
    id: 'connect.nvlExport', label: 'Export CODESYS NVL', readOnly: true, macro: false,
    scope: 'none', available: true, unavailableReason: 'Not available',
    argsSchema: { interfaceId: 'string', floatType: 'string', senderAddress: 'string', listIdPlcToTwin: 'number', listIdTwinToPlc: 'number', intervalMs: 'number', exclude: 'object' },
    impl: () => import('./connect-nvl-export-command').then(m => m.connectNvlExportImpl as CommandImpl<never, unknown>),
  }, {
    id: 'connect.nvlImport', label: 'Import CODESYS NVL', readOnly: false, destructive: true,
    scope: 'none', available: true, unavailableReason: 'Not available', timeoutMs: 60_000,
    argsSchema: { targetInterfaceId: 'string', direction: 'string', list: 'object', signals: 'object', allowWebToPlc: 'boolean', document: 'string', destination: 'string', replaceGatewayConfig: 'boolean' },
    impl: () => import('./connect-nvl-command').then(m => m.connectNvlImportImpl as CommandImpl<never, unknown>),
  }, {
    id: CONNECT_INTERFACE_CREATE_COMMAND, label: 'Create CONNECT interface', readOnly: false, destructive: true,
    scope: 'none', available: true, unavailableReason: 'Not available', timeoutMs: 60_000,
    argsSchema: { document: 'string', interface: 'object', destination: 'string', replaceGatewayConfig: 'boolean' },
    impl: () => import('./connect-file-sync').then(m => m.connectInterfaceCreateImpl as CommandImpl<never, unknown>),
  }, {
    id: 'connect.interfaceRemove', label: 'Remove interface', readOnly: false, destructive: true, scope: 'none', available: true, unavailableReason: 'Not available', timeoutMs: 60_000,
    argsSchema: { document: 'string', interfaceId: 'string' },
    impl: () => import('./connect-file-sync').then(m => m.connectInterfaceRemoveImpl as CommandImpl<never, unknown>),
  }, {
    id: 'connect.interfaceResyncWrites', label: 'Resync inputs', toolClass: 'signal', readOnly: false, destructive: false, scope: 'none', available: true, unavailableReason: 'Not available', timeoutMs: 60_000,
    argsSchema: { interfaceId: 'string' },
    impl: () => import('./connect-file-sync').then(m => m.connectInterfaceResyncWritesImpl as CommandImpl<never, unknown>),
  }, {
    id: 'connect.interfaceReconnect', label: 'Reconnect interface', readOnly: false, scope: 'none', available: true, unavailableReason: 'Not available',
    argsSchema: { interfaceId: 'string' },
    impl: () => import('./connect-file-sync').then(m => m.connectInterfaceReconnectImpl as CommandImpl<never, unknown>),
  }];
}

const registered = new WeakSet<CommandRegistry>();

/** Idempotent eager registration of the CONNECT commands. */
export function ensureConnectCommandsRegistered(
  registry: CommandRegistry = commandRegistry,
): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const d of createConnectCommandDescriptors()) registry.register(d);
}
