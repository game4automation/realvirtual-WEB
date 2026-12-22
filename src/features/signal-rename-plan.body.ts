// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Signal rename planning runs only when a caller requests a preview. */
import type { Object3D } from 'three';
import { IFACE_PATH_PREFIX } from '../core/engine/rv-signal-store';
import { SIGNAL_TYPES, isGeneratedSignalData, isSignalNameTaken, resolveSignalName, trackedSignalOf } from '../core/engine/rv-signal-construction';
import { placementScopeNode } from '../core/engine/rv-instance-scope';
import { resolveSignalAccessName, signalPlacementScopeNode } from '../core/engine/rv-signal-placement-scope';
import { isReleased } from '../core/rv-release-gate';
import { isStringSignalField } from '../core/engine/rv-signal-usage-index';
import type { ConnectSignalRenameOutcome, ConnectSignalRenameWireChange } from '../core/hmi/connect-types';
import {
  SIGNAL_RENAME_SCOPE, SIGNAL_RENAME_STEP_KINDS, getSignalRenamePlcAdapter,
  validateSignalRenameName, rewriteOperatorPanelConfig, rewriteMetadataContent, rewriteSignalMappings, rewriteHistorianSelection,
  type SignalRenameViewerLike, type SignalRenamePlanEnvironment, type SignalRenamePlan,
  type SignalRenameStep, type SignalRenameStepKind, type SignalRenameConnectPort, type SignalRenameConnectInfo,
  type SignalRenameMapping, type SignalRenamePlcPlan,
} from '../core/engine/rv-signal-rename';

const FMU_SIGNAL_MARKER = '_rvFmuSignal';

/** First PLC extras record on a node. */
function plcExtrasOf(node: Object3D): { type: string; data: Record<string, unknown> } | null {
  const rv = node.userData?.realvirtual as Record<string, unknown> | undefined;
  if (!rv) return null;
  for (const type of SIGNAL_TYPES) {
    const data = rv[type];
    if (data && typeof data === 'object') return { type, data: data as Record<string, unknown> };
  }
  return null;
}

function leaf(path: string): string {
  const i = path.lastIndexOf('/');
  return i >= 0 ? path.slice(i + 1) : path;
}

function hasFmuMarker(node: Object3D): boolean {
  for (let cur: Object3D | null = node; cur; cur = cur.parent) {
    if ((cur.userData as Record<string, unknown> | undefined)?.[FMU_SIGNAL_MARKER] === true) return true;
  }
  return false;
}


function localConnectReferences(port: SignalRenameConnectPort, name: string): boolean {
  for (const iface of port.interfaces()) {
    if (iface.signals?.some((s) => s.name === name)) return true;
    for (const t of iface.topics ?? []) if (t.signals?.some((s) => s.name === name)) return true;
  }
  return false;
}

// ─── The planner ─────────────────────────────────────────────────────────

function emptyCounts(): Record<SignalRenameStepKind, number> {
  const out = {} as Record<SignalRenameStepKind, number>;
  for (const k of SIGNAL_RENAME_STEP_KINDS) out[k] = 0;
  return out;
}


export async function planSignalRename(
  viewer: SignalRenameViewerLike,
  path: string,
  newName: string,
  env: SignalRenamePlanEnvironment = {},
  options?: { keepLocal: boolean },
): Promise<SignalRenamePlan> {
  const keepLocal = isReleased('signals.placementLocal') && options?.keepLocal === true;
  const blockers: string[] = [];
  const warnings: string[] = [];
  const steps: SignalRenameStep[] = [];
  const connect: SignalRenameConnectInfo = {
    state: 'not-connected', changedInterfaces: [], changedMappings: 0, inactiveProfiles: [], liveInGateway: false,
  };
  let wireChanges: ConnectSignalRenameWireChange[] = [];
  let renameRevision: string | null = null;

  const registry = viewer.registry ?? null;
  const store = viewer.signalStore ?? null;
  const node = registry?.getNode(path) ?? null;
  const ext = node ? plcExtrasOf(node) : null;

  const finish = (oldName: string, signalType: string, owners: string[]): SignalRenamePlan => {
    const counts = emptyCounts();
    for (const s of steps) counts[s.kind] += s.kind === 'path-reference' ? (s.count ?? 1) : 1;
    return {
      oldName, newName, nodePath: path, signalType, steps, wireChanges, warnings, blockers,
      renameRevision, owners, scope: SIGNAL_RENAME_SCOPE, connect, counts,
      requiresWireConfirmation: wireChanges.length > 0,
      ok: blockers.length === 0,
    };
  };

  if (!registry || !store || !node || !ext) {
    blockers.push(`"${path}" is not a PLC signal of the open document.`);
    return finish('', '', []);
  }

  const tracked = trackedSignalOf(store, node);
  const oldName = tracked?.name ?? resolveSignalName(node, ext.data, tracked?.override).runtime;
  const owners = store.registeredPaths(oldName).filter((p) => !p.startsWith(IFACE_PATH_PREFIX));

  // ── Blockers that need no further look ──
  const nameProblem = validateSignalRenameName(newName);
  if (nameProblem) blockers.push(nameProblem);
  else if (newName === oldName) blockers.push('The new name is the current name.');
  else if (isSignalNameTaken(store, keepLocal ? newName : resolveSignalName(node, { ...ext.data, Name: newName }).runtime)) {
    blockers.push(`A signal named "${newName}" already exists.`);
  }
  if (!keepLocal && isGeneratedSignalData(ext.data)) {
    blockers.push('This signal is generated at load time (component behavior, material flow) and cannot be renamed.');
  }
  if (hasFmuMarker(node)) blockers.push('This signal belongs to an FMU and cannot be renamed.');
  if (!keepLocal && (isReleased('signals.placementLocal') ? signalPlacementScopeNode(node) : placementScopeNode(node))) {
    blockers.push('This signal lies inside a placement — rename it in the asset that defines it.');
  }
  if (!keepLocal && owners.length > 1) {
    blockers.push(`The name "${oldName}" is registered by ${owners.length} model nodes: ${owners.join(', ')}. `
      + 'Rename the duplicates first.');
  }
  if (store.isRenamePending(oldName) || store.isRenamePending(newName)) {
    blockers.push('Another rename of this signal is in progress.');
  }

  // ── CONNECT dry run (the only call out; preview changes nothing) ──
  const port = env.connect ?? null;
  if (!port || !port.isConnected()) {
    warnings.push('CONNECT is not connected — its configuration is neither searched nor changed.');
  } else if (!nameProblem && newName !== oldName) {
    let outcome: ConnectSignalRenameOutcome;
    try {
      outcome = await port.renameSignal(oldName, newName, null, true, null);
    } catch (e) {
      outcome = { kind: 'error', message: e instanceof Error ? e.message : String(e) };
    }
    switch (outcome.kind) {
      case 'ok': {
        const r = outcome.result;
        renameRevision = r.renameRevision;
        wireChanges = [...(r.wireChanges ?? [])];
        connect.changedInterfaces = [...(r.changedInterfaces ?? [])];
        connect.changedMappings = r.changedMappings ?? 0;
        connect.inactiveProfiles = [...(r.inactiveProfiles ?? [])];
        connect.liveInGateway = !!r.liveInGateway;
        if (connect.changedInterfaces.length > 0 || connect.changedMappings > 0 || connect.liveInGateway) {
          connect.state = 'rename';
          const ids = connect.changedInterfaces.map((c) => c.id);
          steps.push({
            kind: 'connect', write: true,
            label: ids.length > 0 ? ids.join(', ') : 'CONNECT gateway',
            detail: [
              ids.length > 0 ? `${ids.length} interface${ids.length === 1 ? '' : 's'}` : null,
              connect.changedMappings > 0 ? `${connect.changedMappings} mapping${connect.changedMappings === 1 ? '' : 's'}` : null,
              connect.liveInGateway ? 'live value moves' : null,
            ].filter(Boolean).join(' · '),
          });
        } else {
          connect.state = 'no-references';
        }
        if (connect.inactiveProfiles.length > 0) {
          warnings.push(`Inactive CONNECT profiles still use "${oldName}" and are not changed: ${connect.inactiveProfiles.join(', ')}.`);
        }
        break;
      }
      case 'unsupported':
        connect.state = 'unsupported';
        if (localConnectReferences(port, oldName)) {
          blockers.push('This CONNECT version cannot rename signals, and its configuration uses this signal — update CONNECT.');
        } else {
          warnings.push('This CONNECT version cannot rename signals; its configuration does not use this signal.');
        }
        break;
      case 'name-collision':
        connect.state = 'error';
        blockers.push(`CONNECT already has a signal named "${newName}".`);
        break;
      case 'validation':
        connect.state = 'error';
        blockers.push(`CONNECT rejected the rename: ${outcome.detail}`);
        break;
      default:
        connect.state = 'error';
        blockers.push(`CONNECT is not reachable — the rename cannot be checked against its configuration${
          outcome.kind === 'error' ? ` (${outcome.message})` : ''}.`);
    }
  }
  const connectRenames = connect.state === 'rename';

  // ── Model document: the name itself ──
  if (!keepLocal) steps.push({
    kind: 'signal-name', write: true, doc: 'model', label: leaf(path), detail: `${ext.type}.Name`,
    nodePath: path, componentType: ext.type, field: 'Name', value: newName,
    prev: typeof ext.data.Name === 'string' ? ext.data.Name : undefined,
  });

  // ── One pass over the registry: string fields, panels, metadata, node mappings ──
  registry.forEachNode((nodePath, n) => {
    if (registry.getPathForNode(n) !== nodePath) return; // alias
    const rv = n.userData?.realvirtual as Record<string, unknown> | undefined;
    if (!rv) return;
    for (const componentType in rv) {
      const data = rv[componentType];
      if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
      const rec = data as Record<string, unknown>;
      if (componentType === 'WebOperatorPanel') {
        if (keepLocal) continue; // Batch panels are planned once, with their owner context.
        const r = rewriteOperatorPanelConfig(rec.Config, oldName, newName, isReleased('signals.placementLocal') ? raw => {
          if (resolveSignalAccessName(n, raw) !== oldName) return raw;
          return signalPlacementScopeNode(n) || raw.startsWith('/') ? `/${newName}` : newName;
        } : undefined);
        if (r.kind === 'changed') {
          steps.push({
            kind: 'operator-panel', write: true, doc: 'model', label: leaf(nodePath),
            detail: `${r.count} panel field${r.count === 1 ? '' : 's'}`,
            nodePath, componentType, field: 'Config', value: r.value, prev: rec.Config,
          });
        } else if (r.kind === 'error') {
          blockers.push(`Operator panel "${nodePath}": ${r.reason}.`);
        }
        continue;
      }
      if (componentType === 'RuntimeMetadata') {
        const content = rec.content;
        if (typeof content === 'string' && content.includes(oldName)) {
          const r = rewriteMetadataContent(content, oldName, newName);
          if (r.count > 0) {
            if (newName.includes('<')) blockers.push(`Metadata of "${nodePath}" cannot carry a name containing "<".`);
            steps.push({
              kind: 'metadata', write: true, doc: 'model', label: leaf(nodePath),
              detail: `${r.count} <signal> tag${r.count === 1 ? '' : 's'}`,
              nodePath, componentType, field: 'content', value: r.value, prev: content,
            });
          }
        }
        continue;
      }
      if (componentType === 'SignalLinks') {
        const mappings = rec.Mappings;
        if (Array.isArray(mappings)) {
          const next = rewriteSignalMappings(mappings as SignalRenameMapping[], oldName, newName, connectRenames);
          if (next) {
            steps.push({
              kind: 'signal-link', write: true, doc: 'overlay', label: leaf(nodePath), detail: 'SignalLinks.Mappings',
              nodePath, componentType, field: 'Mappings', value: next, prev: mappings,
            });
          }
        }
        continue;
      }
      if (componentType !== 'WebSensor' && componentType !== 'ConnectSignal') continue;
      for (const field in rec) {
        if (rec[field] !== oldName || !isStringSignalField(componentType, field)) continue;
        steps.push({
          kind: 'string-field', write: true, doc: 'model', label: leaf(nodePath), detail: `${componentType}.${field}`,
          nodePath, componentType, field, value: newName, prev: oldName,
        });
      }
    }
  });

  // ── Path references (informational): the cached usage index ──
  const usages = viewer.signalUsage?.usages(oldName) ?? [];
  const pathRefs = usages.filter((u) => !u.byName && (u.kind === 'component-field' || u.kind === 'logic-step'));
  if (pathRefs.length > 0) {
    steps.push({
      kind: 'path-reference', write: false, label: 'Path references', count: pathRefs.length,
      detail: `${pathRefs.length} reference${pathRefs.length === 1 ? '' : 's'} by path stay valid`,
    });
  }
  // A connect bridge in the index that CONNECT does not rename (old gateway, not connected) stays behind.
  if (!connectRenames && usages.some((u) => u.kind === 'connect-mapping')) {
    warnings.push(`CONNECT bridges use "${oldName}" and are not changed.`);
  }

  // ── PLC programs (private seam) ──
  const plc = env.plc === undefined ? getSignalRenamePlcAdapter() : env.plc;
  if (plc && !nameProblem && newName !== oldName) {
    let res: SignalRenamePlcPlan;
    try {
      res = plc.planRename(viewer.scene ?? null, oldName, newName);
    } catch (e) {
      res = { edits: [], blockers: [`The PLC programs could not be checked: ${e instanceof Error ? e.message : String(e)}`] };
    }
    for (const b of res.blockers) blockers.push(b);
    for (const w of res.warnings ?? []) warnings.push(w);
    for (const e of res.edits) {
      steps.push({
        kind: 'plc-program', write: true, doc: 'model', label: e.programName,
        detail: e.change === 'pragma-added' ? 'pragma added' : 'pragma updated',
        nodePath: e.nodePath, componentType: 'PLCProgram', field: 'Code', value: e.nextCode, prev: e.prevCode,
        programName: e.programName,
      });
    }
  }

  // ── Planner placements (document edits, resolved by the coordinator) ──
  for (const p of env.placed?.list() ?? []) {
    if (!p.signalMappings || p.signalMappings.length === 0) continue;
    const next = rewriteSignalMappings(p.signalMappings, oldName, newName, connectRenames);
    if (!next) continue;
    steps.push({
      kind: 'placed-mapping', write: true, label: p.label ?? p.id, detail: 'planner bindings',
      placedId: p.id, value: next, prev: p.signalMappings.map((m) => ({ ...m })),
    });
  }

  // ── Historian (journal) ──
  const selected = env.historian?.selected() ?? [];
  const nextSelection = rewriteHistorianSelection(selected, oldName, newName);
  if (nextSelection) {
    steps.push({
      kind: 'historian', write: true, label: 'Historian', detail: 'trend selection',
      value: nextSelection, prev: [...selected],
    });
    warnings.push(`Historian: new values are recorded under "${newName}"; the history of "${oldName}" stays under the old name.`);
  }

  return finish(oldName, ext.type, owners);
}
