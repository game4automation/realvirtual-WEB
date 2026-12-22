// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mcp-signal-automap-tools — signal auto-map operations (plan-545): match the loaded
 * model's PLC signals against an S7 or PLCSIM Advanced interface of the connected
 * CONNECT gateway, and optionally write the mappable ones into it.
 *
 * Same report as the ConnectPanel's auto-map strip (both call
 * `checkAutoMap` / `applyAutoMap` in connect-store). Registry commands separate
 * the read-only check from the interface configuration write (plan-2007).
 *
 * Implementation routines for registry commands (plan-2007).
 */

import type { RVViewer } from '../../core/rv-viewer';
import { applyAutoMap, checkAutoMap } from '../../core/hmi/connect-signal-ops';
import {
  autoMapProtocolOf,
  getConnectSnapshot,
  getSignalSchema,
  isModelManagedInterfaceType,
} from '../../core/hmi/connect-state';
import { fetchInterfaces } from '../../core/hmi/connect-config-ops';
import { collectModelPlcSignals, summariseReport } from '../../core/import/rv-plc-automap';
import { collectPlantInternalSignals } from '../../core/engine/rv-plant-internal-signals';
import {
  collectComponentUsages,
  collectPlcUsages,
  type SignalUsage,
  type SignalUsageViewerLike,
} from '../../core/engine/rv-signal-usage-index';
import { getPlcRuntime, type PlcRuntime } from '../../core/plc-control';
import {
  RECONCILE_CATEGORIES,
  reconcileSignals,
  UNSUPPORTED_TYPE_HINT,
  type ReconcileCategory,
  type ReconcileEntry,
  type ReconcileReport,
} from '../../core/import/rv-signal-reconcile';

/** Entries per category before the payload says "+N more" — the report is a summary, not a dump. */
const RECONCILE_NAME_CAP = 50;

/** One interface's report, compacted for a tool payload. */
function summariseReconcile(report: ReconcileReport): Record<string, unknown> {
  const categories: Partial<Record<ReconcileCategory, unknown>> = {};
  for (const category of RECONCILE_CATEGORIES) {
    const rows = report.entries.filter((e) => e.category === category);
    if (rows.length === 0) continue;
    categories[category] = {
      count: rows.length,
      names: rows.slice(0, RECONCILE_NAME_CAP).map(describe),
      more: Math.max(0, rows.length - RECONCILE_NAME_CAP),
    };
  }
  return {
    interfaceId: report.interfaceId,
    interfaceType: report.interfaceType,
    total: report.entries.length,
    counts: report.counts,
    categories,
  };
}

/** `name`, plus whatever makes the row actionable (the other spelling, the topic, the hint). */
function describe(entry: ReconcileEntry): string {
  const parts: string[] = [entry.name];
  if (entry.slot?.topic) parts.push(`topic ${entry.slot.topic}`);
  if (entry.suggestion === UNSUPPORTED_TYPE_HINT) parts.push(UNSUPPORTED_TYPE_HINT);
  else if (entry.category === 'plant-internal' && entry.suggestion) parts.push(entry.suggestion);
  else if (entry.suggestion) parts.push(`model: ${entry.suggestion}`);
  if (entry.category === 'type-mismatch') {
    parts.push(`model ${entry.modelType ?? '?'}/${entry.modelDataType ?? '?'} vs `
      + `plc ${entry.slot?.type ?? '?'}/${entry.slot?.dataType ?? '?'}`);
  }
  return parts.join(' · ');
}

/** Operation body shared by the registry command (plan-2007). */
export async function automap(
  viewer: RVViewer | undefined,
  interfaceId?: string,
  mode?: string,
): Promise<string> {
  if (!viewer) return JSON.stringify({ error: 'No viewer' });
  const snap = getConnectSnapshot();
  if (snap.state !== 'connected') {
    return JSON.stringify({ error: 'Not connected to a CONNECT gateway — connect in the CONNECT panel first.' });
  }
  const wanted = (mode ?? 'check').trim().toLowerCase() || 'check';
  if (wanted !== 'check' && wanted !== 'apply') {
    return JSON.stringify({ error: `Unknown mode "${mode}" — use check or apply` });
  }

  await fetchInterfaces();
  const candidates = getConnectSnapshot().interfaces.filter((i) => autoMapProtocolOf(i.type) !== null);
  let id = interfaceId?.trim();
  if (!id) {
    if (candidates.length !== 1) {
      return JSON.stringify({
        error: candidates.length === 0
          ? 'No S7 or PlcSimAdvanced interface on the gateway — add one first.'
          : 'Several S7 / PlcSimAdvanced interfaces — pass interfaceId.',
        interfaces: candidates.map((i) => ({ id: i.id, type: i.type })),
      });
    }
    id = candidates[0].id;
  } else if (!candidates.some((i) => i.id === id)) {
    return JSON.stringify({
      error: `Interface "${id}" not found or not of type S7 / PlcSimAdvanced`,
      interfaces: candidates.map((i) => ({ id: i.id, type: i.type })),
    });
  }

  const model = collectModelPlcSignals(viewer);
  try {
    const report = wanted === 'apply' ? await applyAutoMap(id, model) : await checkAutoMap(id, model);
    return JSON.stringify({ mode: wanted, ...summariseReport(report, 100) });
  } catch (err) {
    return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
  }
}

// ─── Direction preflight (plan-2337) ────────────────────────────────────

/** Who writes a signal in a finding of the direction preflight. */
export type DirectionWriter = 'component' | 'plant-logic' | 'virtual-plc';

/** One STATIC direction finding: the model is wired to write a signal against the PLC direction. */
export interface DirectionFinding {
  signal: string;
  /** The model signal's type (`PLCOutputBool`, …). */
  signalType: string;
  /**
   * `model-writes-plc-output` — a component feedback slot or plant logic writes a PLC output
   * (an external PLC writes it too, contract-signals 1); `virtual-plc-writes-plc-input` — an ST
   * program assigns a PLC input. The virtual PLC writing its OWN outputs is never a finding.
   */
  kind: 'model-writes-plc-output' | 'virtual-plc-writes-plc-input';
  writer: DirectionWriter;
  /** Where: node path + component.field, plant root/step, or program + line. */
  at: string;
  /** CONNECT interfaces whose report names the same signal (only while connected). */
  coupledTo?: string[];
}

/** One RUNTIME observation from the writer inventory: a local writer has written a PLC output. */
export interface DirectionObservation {
  signal: string;
  signalType: string;
  writerId: string;
  writerKind: string;
  writeCount: number;
}

export interface DirectionPreflight {
  /** From the model and the ST sources — known before the first write. */
  static: DirectionFinding[];
  /** From the writer inventory — what actually wrote so far (separate on purpose). */
  observed: DirectionObservation[];
}

type PreflightViewer = SignalUsageViewerLike & Parameters<typeof collectPlantInternalSignals>[0];

/** Writer kinds of the inventory that are the controller's own path, never a finding. */
const CONTROLLER_KINDS = new Set(['interface', 'remote', 'replay', 'debug']);

/**
 * Static + observed direction preflight (plan-2337): finds "the model writes a PLC
 * output" before anything is written — component feedback slots bound to a PLC output,
 * plant logic that keeps running with an external PLC, an ST program assigning a PLC
 * input — and, separately, what the writer inventory has seen. Read-only, on demand.
 */
export function collectDirectionPreflight(
  viewer: PreflightViewer | null | undefined,
  plc: PlcRuntime | null = getPlcRuntime(),
): DirectionPreflight {
  const out: DirectionPreflight = { static: [], observed: [] };
  const store = viewer?.signalStore;
  if (!viewer || !store) return out;
  const typeOf = (name: string): string => store.getType(name) ?? '';
  const seen = new Set<string>();
  const add = (f: DirectionFinding) => {
    const key = `${f.kind}|${f.signal}|${f.writer}|${f.at}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.static.push(f);
  };

  for (const [signal, { writer }] of collectPlantInternalSignals(viewer)) {
    add({ signal, signalType: typeOf(signal) || 'PLCOutput', kind: 'model-writes-plc-output', writer: 'plant-logic', at: writer });
  }
  const usages: SignalUsage[] = [];
  const sink = { add: (u: SignalUsage) => { usages.push(u); } };
  collectComponentUsages(viewer, sink);
  collectPlcUsages(plc, sink);
  for (const u of usages) {
    if (!u.written) continue;
    const type = typeOf(u.signal);
    if (u.kind === 'component-field' && type.startsWith('PLCOutput')) {
      add({ signal: u.signal, signalType: type, kind: 'model-writes-plc-output', writer: 'component', at: `${u.nodePath ?? u.label} ${u.detail ?? ''}`.trim() });
    } else if (u.kind === 'plc-program' && type.startsWith('PLCInput')) {
      add({ signal: u.signal, signalType: type, kind: 'virtual-plc-writes-plc-input', writer: 'virtual-plc', at: `${u.plcProgramName ?? u.label} line ${u.line ?? '?'}` });
    }
  }

  for (const row of store.getWriterInventory()) {
    const type = typeOf(row.signal);
    if (!type.startsWith('PLCOutput')) continue;
    if (CONTROLLER_KINDS.has(row.writerKind)) continue;
    // The virtual PLC's own output writer (`plc-program:<name>` slot context) is legitimate.
    if (row.slotContext?.startsWith('plc-program:')) continue;
    out.observed.push({ signal: row.signal, signalType: type, writerId: row.writerId, writerKind: row.writerKind, writeCount: row.writeCount });
  }
  return out;
}

/** Marks each finding with the interfaces whose reconcile report names its signal. */
function markCouplings(preflight: DirectionPreflight, reports: readonly ReconcileReport[]): void {
  for (const f of preflight.static) {
    const ids = reports
      .filter((r) => r.entries.some((e) => e.name === f.signal && e.category !== 'missing-in-plc' && e.category !== 'name-variant'))
      .map((r) => r.interfaceId);
    if (ids.length > 0) f.coupledTo = ids;
  }
}

/** Read-only command body (plan-2007; direction preflight plan-2337). */
export async function querySignalReconcile(
  viewer: RVViewer | undefined,
  interfaceId?: string,
): Promise<string> {
  if (!viewer) return JSON.stringify({ error: 'No viewer' });
  // The direction preflight needs no gateway: it answers whenever a model is loaded.
  const direction = viewer.registry ? collectDirectionPreflight(viewer as unknown as PreflightViewer) : null;
  const snap = getConnectSnapshot();
  if (snap.state !== 'connected') {
    return JSON.stringify({
      error: 'Not connected to a CONNECT gateway — connect in the CONNECT panel first.',
      ...(direction ? { direction } : {}),
    });
  }
  const id = interfaceId?.trim();
  // Model-managed interfaces (FMI) are provisioned FROM the model, so a report about them would
  // only restate it (same rule as `reconcileInterfaces` in the store).
  const candidates = snap.interfaces.filter((i) => !isModelManagedInterfaceType(i.type));
  const wanted = id ? candidates.filter((i) => i.id === id) : candidates;
  if (wanted.length === 0) {
    return JSON.stringify({
      error: id ? `Interface "${id}" not found` : 'No CONNECT interface to reconcile',
      interfaces: candidates.map((i) => ({ id: i.id, type: i.type })),
      ...(direction ? { direction } : {}),
    });
  }
  const model = collectModelPlcSignals(viewer);
  const reports = wanted.map((iface) => reconcileSignals(model, iface, getSignalSchema(iface.type)));
  if (direction) markCouplings(direction, reports);
  return JSON.stringify({
    modelSignals: model.length,
    interfaces: reports.map(summariseReconcile),
    ...(direction ? { direction } : {}),
  });
}
