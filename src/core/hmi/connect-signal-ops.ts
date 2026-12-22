// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** CONNECT signal ops (plan-2364). */

import { type SetAllowWebToPlcResult, type ConnectSignalRenameOutcome, type ConnectSignalRenameResult, type ConnectSignalRenameStatus, type WireDiscoveredSignal, type ConnectInterfaceSignal, type ConnectInterface, type ConnectConfigOp, type SignalBindingRequest, type SignalBindingOutcome, type ConnectInterfaceType, type SignalValidationResult, type SignalRenameProgress, type SignalDialogSaveRequest, type SignalDialogSaveOutcome, type ConnectConfigPlanBase, type ConnectConfigOpsCommit, type ImportTagTableParams, type ConnectMqttTopic, type MqttSparkplugSettings, type WireDiscoveryResult, type PlcSimAdvancedSettings, type ImportSewSymbolTableParams, type ImportSewUdpSymbolTableParams } from './connect-types';
import { _store, _refused, _configTarget, _isConfigTarget, mapDiscoveredSignal, modelTypeIndex, discoveredSignalWireType, _ifaceOrThrow, findSignalInContainer, signalUpsertOp, _signalContainerPatch, type RenameStep, _renameStoreRevision, _connectState, _newOperationId, _renameRefusal, isConnectConfigPlanCurrent, ConnectConfigPlanStaleError, CONNECT_OPS_REQUIRED_MESSAGE, getConnectConfigPlanBase, getSignalSchema, ConnectConfigLimitError, ADDRESS_VALIDATE_CONCURRENCY, _tagsToSignals, _autoMapDiscovery, autoMapProtocolOf, _autoMapError, nextInterfaceId, type ConnectErrorBody, normalizeConnectInterface, _markInterfacesWritten, _topicSignalsToConfig, multiTabImportOps } from './connect-state';
import { _gatewayFetch, connectRestFetch, _fetchJson, _readGatewayJson, _errorMessage } from './connect-rest';
import { fetchInterfaces, _runConfigOps, updateInterface, addInterface } from './connect-config-ops';
import { type ModelPlcSignal, type DiscoveredPlcTag, type AutoMapReport, matchPlcSignals, mergeDataBlockFilter, legacyAdoptOps, buildInterfaceSignals, sameSignals } from '../import/rv-plc-automap';
import { type FillAddressPlan, planFillAddresses, fillAddressOps } from '../import/rv-fill-addresses';
import { configOpsLimitError, rawRowLimitError } from './connect-ops-limits';
import { type ParsedAddressTable, type AddressImportOptions, type AddressImportPlan, rowsToValidate, planAddressTableImport, addressImportOps } from '../import/rv-address-table-import';
import { type S7Tag, type ParsedTopic } from '../import/s7-tag-table';
import { PLCSIMADVANCED_SETTINGS_DEFAULTS, UDP_SETTINGS_DEFAULTS } from './connect-profiles';
import { buildJsonTopicsFromRows } from '../import/sew-symbol-table';
import { connectDocumentContext, usesDocumentLease } from './connect-document-lease';
import { fetchSparkplugCache, discoveredSignalKey, discoveryNames, rememberBrowse } from './connect-discovery-selection';
import { isSparkplugInterface } from './connect-interface-kind';
import type { SparkplugDiscoveryOptions } from './connect-types';


/** The stable `code` of an error body, or null when the body carries none. */
async function _responseCode(resp: Response): Promise<string | null> {
  try {
    const body = JSON.parse(await resp.text()) as { code?: unknown };
    return typeof body.code === 'string' ? body.code : null;
  } catch {
    return null;
  }
}

/**
 * Open (or close) the write gate of ONE interface through the dedicated endpoint
 * `PUT /config/interfaces/{id}/allow-web-to-plc` (plan-562 F3/F7).
 *
 * There is deliberately NO fallback to `PUT /config/interfaces/{id}`: that route
 * replaces the whole interface from a cached copy, so using it here would let a
 * one-click "Allow writes" silently revert whatever another client changed in
 * the meantime. `revision` is the `configRevision` of the status snapshot the
 * user was shown; the gateway compares it inside its own config lock and answers
 * 409 when the interface has moved on.
 */
export async function setAllowWebToPlc(
  id: string,
  revision: string,
  allow = true,
): Promise<SetAllowWebToPlcResult> {
  const base = _store.getSnapshot().serverUrl;
  let resp: Response;
  try {
    resp = await _gatewayFetch(
      `${base}/config/interfaces/${encodeURIComponent(id)}/allow-web-to-plc`,
      { method: 'PUT', body: JSON.stringify({ allow, revision }) },
    );
  } catch (err) {
    return { kind: 'error', message: err instanceof Error ? err.message : 'Request failed' };
  }
  if (resp.ok) {
    await fetchInterfaces();
    return { kind: 'ok' };
  }
  // 405 is the gateway answering "this route exists for other verbs"; a 404
  // WITHOUT a stable code is the SPA fallback of a CONNECT that never had the
  // route. Both mean "update CONNECT", never "the interface is gone".
  if (resp.status === 405) return { kind: 'unsupported' };
  const message = await _errorMessage(resp.clone());
  const code = await _responseCode(resp);
  if (resp.status === 404) {
    return code === 'interface-not-found' ? { kind: 'gone' } : { kind: 'unsupported' };
  }
  if (resp.status === 409) return { kind: 'changed' };
  return { kind: 'error', message };
}

/**
 * Rename one signal in the active CONNECT configuration (plan-590 F1/§2.5):
 * every `Signals[]` / `Topics[].Signals[]` entry and both sides of every
 * mapping, in one persist; the gateway's live value, force and subscribers move
 * with it. `preview: true` changes nothing and returns the `renameRevision` the
 * apply must echo. Undo is the same call with the names swapped and a NEW
 * operation id. A CONNECT without the endpoint answers `unsupported` — a rename
 * with CONNECT references must then be refused ("update CONNECT").
 *
 * On a committed apply the interface list is re-read, like every other config write.
 */
export async function renameSignal(
  oldName: string,
  newName: string,
  renameRevision: string | null,
  preview: boolean,
  operationId: string | null = null,
  opts: { signal?: AbortSignal } = {},
): Promise<ConnectSignalRenameOutcome> {
  const base = _store.getSnapshot().serverUrl;
  let resp: Response;
  try {
    resp = await _gatewayFetch(`${base}/config/signals/rename`, {
      method: 'POST',
      body: JSON.stringify({ operationId, oldName, newName, renameRevision, preview }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (err) {
    if (_refused(err)) return { kind: 'validation', detail: (err as Error).message };
    return { kind: 'error', message: err instanceof Error ? err.message : 'Request failed' };
  }
  if (resp.status === 404 || resp.status === 405) return { kind: 'unsupported' };
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(await resp.text()) as Record<string, unknown>;
  } catch {
    // A non-JSON answer is not the gateway's endpoint (SPA fallback of an old CONNECT, a proxy page).
    return resp.ok ? { kind: 'unsupported' } : { kind: 'error', message: `HTTP ${resp.status}: ${resp.statusText}` };
  }
  const code = typeof body.code === 'string' ? body.code : null;
  const revision = typeof body.renameRevision === 'string' ? body.renameRevision : null;
  if (resp.ok) {
    const result = body as unknown as ConnectSignalRenameResult;
    if (result.status === 'committed' && (result.changedInterfaces?.length ?? 0) + (result.changedMappings ?? 0) > 0) {
      await fetchInterfaces();
    }
    return { kind: 'ok', result };
  }
  if (resp.status === 409 && code === 'revision-mismatch') return { kind: 'revision-mismatch', renameRevision: revision };
  if (resp.status === 409 && code === 'name-collision') {
    return {
      kind: 'name-collision', renameRevision: revision,
      ...(typeof body.detail === 'string' ? { detail: body.detail } : {}),
    };
  }
  if (resp.status === 400 && code === 'validation') {
    return { kind: 'validation', detail: typeof body.detail === 'string' ? body.detail : 'Invalid rename request' };
  }
  if (resp.status === 500 && code === 'failed-after-persist') {
    return { kind: 'failed-after-persist', operationId: typeof body.operationId === 'string' ? body.operationId : operationId };
  }
  return { kind: 'error', message: code ?? `HTTP ${resp.status}: ${resp.statusText}` };
}

/**
 * The recorded outcome of a rename apply (plan-590 §2.1 "verlorene Antwort").
 * `null` when the gateway could not be asked (or is too old to know the route).
 */
export async function fetchSignalRenameStatus(operationId: string): Promise<ConnectSignalRenameStatus | null> {
  const base = _store.getSnapshot().serverUrl;
  try {
    const resp = await connectRestFetch(`${base}/config/signals/rename/${encodeURIComponent(operationId)}`);
    if (!resp.ok) return null;
    const body = JSON.parse(await resp.text()) as { status?: unknown };
    switch (body.status) {
      case 'pending': case 'committed': case 'rejected': case 'failed-after-persist': case 'unknown':
        return body.status;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/**
 * Run a discovery bound to the gateway it was started on (plan-2025 P7 recheck). Gateway address and
 * connection epoch are held BEFORE the request; an answer that arrives after the tab moved to another
 * gateway (or reconnected) is discarded - it never reaches the store. Returns `stale: true` then.
 */
let discoveryRequest = 0;
let activeDiscovery: { interfaceId: string; target: ReturnType<typeof _configTarget>; controller: AbortController } | null = null;

/** Close only the discovery owned by this window/target; never cancel a newer gateway's request. */
export function cancelDiscovery(interfaceId: string, target = _configTarget()): void {
  const active = activeDiscovery;
  if (!active || active.interfaceId !== interfaceId || active.target.epoch !== target.epoch
    || active.target.baseUrl !== target.baseUrl || active.target.documentContext !== target.documentContext) return;
  active.controller.abort();
  activeDiscovery = null;
  ++discoveryRequest;
  if (_isConfigTarget(target)) _store.set({ discoveryLoading: false });
}

async function _discoverBound(interfaceId: string, options?: SparkplugDiscoveryOptions, cacheOnly = false): Promise<{ stale: boolean }> {
  activeDiscovery?.controller.abort();
  const target = _configTarget();
  const controller = new AbortController();
  const operation = { interfaceId, target, controller };
  activeDiscovery = operation;
  const request = ++discoveryRequest;
  const active = _store.getSnapshot().activeInterfaceId;
  const current = () => !controller.signal.aborted && request === discoveryRequest
    && _isConfigTarget(target) && _store.getSnapshot().activeInterfaceId === active;
  // Invalidate immediately on close, reconnect or target switch, including a switch away and back.
  const unsubscribe = _store.subscribe(() => {
    if (current() || controller.signal.aborted) return;
    controller.abort();
    if (activeDiscovery === operation) {
      activeDiscovery = null;
      _store.set({ discoveryLoading: false });
    }
  });
  const iface = _store.getSnapshot().interfaces.find(i => i.id === interfaceId);
  const sparkplug = !!iface && isSparkplugInterface(iface);
  const scope = options ?? (sparkplug ? { groupFilter: iface?.mqtt?.sparkplugDefaults?.groupFilter } : undefined);
  _store.set({ discoveryLoading: true, ...(!sparkplug ? { discoveredSignals: [], discoveryNotes: undefined, discoverySparkplug: undefined } : {}) });
  let liveFinished = false;
  const apply = (resp: WireDiscoveryResult, loading: boolean) => {
    const selected = new Set(_store.getSnapshot().discoveredSignals.filter(s => s.selected).map(discoveredSignalKey));
    const discovered = (resp.signals ?? []).map(mapDiscoveredSignal).map(s => ({ ...s, selected: s.suggestedName !== '' && selected.has(discoveredSignalKey(s)) }));
    rememberBrowse(interfaceId, discovered);
    _store.set({ discoveredSignals: discovered, discoveryNotes: resp.notes, discoverySparkplug: resp.sparkplug, discoveryLoading: loading });
  };
  // The cache request runs beside the live browse; a late cache can never overwrite its answer.
  const cache = sparkplug && !cacheOnly ? fetchSparkplugCache(interfaceId, scope, controller.signal).then(resp => {
    if (current() && !liveFinished) apply(resp, true);
  }).catch(() => { /* An older gateway may not have the cache route. Live browse still runs. */ }) : Promise.resolve();

  try {
    // POST runs discovery (subscribe to '#' for a window) and returns the signals directly.
    const resp = cacheOnly ? await fetchSparkplugCache(interfaceId, scope, controller.signal)
      : await _fetchJson<WireDiscoveryResult>(`/discover/${encodeURIComponent(interfaceId)}/start`, {
        method: 'POST', signal: controller.signal, ...(scope ? { body: JSON.stringify(scope) } : {}),
      });
    liveFinished = true;
    if (!current()) return { stale: true };
    apply(resp, false);
  } catch (err) {
    if (!current()) return { stale: true };
    await cache;
    liveFinished = true;
    if (!current()) return { stale: true };
    console.error('[connect-store] Discovery failed:', err);
    _store.set({ discoveryLoading: false, discoveryNotes: [...(_store.getSnapshot().discoveryNotes ?? []), err instanceof Error ? err.message : 'Discovery failed.'] });
  } finally {
    controller.abort();
    unsubscribe();
    if (activeDiscovery === operation) activeDiscovery = null;
  }
  return { stale: false };
}

/** Start signal discovery for the active interface (an answer of a gateway no longer connected is dropped). */
export async function startDiscovery(interfaceId: string, options?: SparkplugDiscoveryOptions): Promise<void> {
  await _discoverBound(interfaceId, options);
}

/** Search remembered names on CONNECT before truncation, without starting another live scan. */
export async function searchSparkplugDiscovery(interfaceId: string, options: SparkplugDiscoveryOptions): Promise<void> {
  await _discoverBound(interfaceId, options, true);
}

/** Import PLCnext Engineer variables into the existing discovery/bind workflow. */
export async function importVariableList(interfaceId: string, text: string): Promise<{ count: number; warnings: string[] }> {
  const target = _configTarget();
  _store.set({ activeInterfaceId: interfaceId, discoveryLoading: true, discoveredSignals: [] });

  try {
    const resp = await _fetchJson<{ signals: WireDiscoveredSignal[]; warnings: string[] }>(
      `/discover/${encodeURIComponent(interfaceId)}/import`,
      { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: text },
    );
    if (!_isConfigTarget(target)) return { count: 0, warnings: [] };
    const discovered = resp.signals.map(mapDiscoveredSignal);
    rememberBrowse(interfaceId, discovered);
    _store.set({ activeInterfaceId: interfaceId, discoveredSignals: discovered, discoveryLoading: false });
    return { count: discovered.length, warnings: resp.warnings };
  } catch (err) {
    if (!_isConfigTarget(target)) return { count: 0, warnings: [] };
    _store.set({ discoveryLoading: false });
    throw err;
  }
}
/**
 * Bind selected discovered signals to the active interface. `modelSignals` (the loaded model's PLC
 * signals) make a same-named model signal's wire type binding for the new coupling.
 */
export async function bindSelectedSignals(
  interfaceId: string,
  modelSignals: readonly ModelPlcSignal[] = [],
): Promise<void> {
  const target = _configTarget();
  const active = _store.getSnapshot().activeInterfaceId;
  const current = () => _isConfigTarget(target) && _store.getSnapshot().activeInterfaceId === active;
  const selected = _store.getSnapshot().discoveredSignals.filter(s => s.selected);
  if (selected.length === 0) return;

  const modelTypes = modelTypeIndex(modelSignals);
  const names = discoveryNames(_store.getSnapshot().interfaces.find(i => i.id === interfaceId));
  const bindings = selected.map(s => {
    const signalName = names.effective(s);
    if (!signalName) throw new Error(`${s.displayName}: only via mapping`);
    const modelType = modelTypes.get(signalName);
    if (modelType && s.direction !== 'unknown' && !modelType.startsWith(s.direction === 'input' ? 'PLCInput' : 'PLCOutput')) {
      throw new Error(`Direction conflict for '${signalName}': controller ${s.direction}, model ${modelType}`);
    }
    return {
      protocolAddress: s.protocolAddress, signalName,
      type: discoveredSignalWireType(s.direction, s.dataType, modelType),
      ...(s.dataType ? { dataType: s.dataType } : {}),
      ...(s.comment ? { comment: s.comment } : {}),
      record: false,
      ...(s.topic ? { topic: s.topic } : {}),
    };
  });

  try {
    await _fetchJson<unknown>(`/discover/${interfaceId}/bind`, {
      method: 'POST',
      body: JSON.stringify(bindings),
    });
    if (!current()) return;
    // Refresh interfaces to reflect new signals
    await fetchInterfaces();
    if (!current()) return;
    // Clear discovery state
    _store.set({ discoveredSignals: [], discoveryNotes: undefined, discoverySparkplug: undefined });
  } catch (err) {
    console.error('[connect-store] Bind failed:', err);
    throw err;
  }
}

/**
 * Add a manually created signal to an interface. Throws with a readable message on a 409 name
 * collision. `topic` writes into that MQTT topic's own `signals` list instead of the flat one.
 */
export async function addSignal(
  interfaceId: string,
  signal: ConnectInterfaceSignal,
  topic?: string,
): Promise<void> {
  const iface = _ifaceOrThrow(interfaceId);
  if (topic !== undefined && !(iface.topics ?? []).some(t => t.topic === topic)) {
    throw new Error(`Interface '${interfaceId}' has no topic '${topic}'`);
  }
  // plan-2025 F10: an upsert would silently UPDATE a same-named entry — "add" keeps its meaning.
  if (findSignalInContainer(iface, signal.name, topic)) {
    throw new Error(`Signal '${signal.name}' already exists on '${interfaceId}'${topic !== undefined ? ` (topic '${topic}')` : ''}`);
  }
  if (await _runConfigOps([signalUpsertOp(interfaceId, signal, topic)], 'interfaces')) return;
  await updateInterface(interfaceId, _signalContainerPatch(iface, topic, s => [...s, signal]));
}

/**
 * Update (or rename) an existing signal on an interface. `originalName` identifies the signal —
 * pass the pre-edit name so renames replace the old entry instead of duplicating it. `topic` edits
 * that MQTT topic's own list; a same-named signal in another container stays untouched.
 */
export async function updateSignal(
  interfaceId: string,
  originalName: string,
  signal: ConnectInterfaceSignal,
  topic?: string,
): Promise<void> {
  const iface = _ifaceOrThrow(interfaceId);
  if (originalName !== signal.name) {
    // plan-2025 F10 / SOL #4: a rename goes through /config/signals/rename (mappings + live value move
    // along), never as a replaced entry. The resumable two-step lives in saveSignalFromDialog.
    const outcome = await saveSignalFromDialog({ interfaceId, topic, originalName, signal });
    if (outcome.kind !== 'saved') throw new Error(outcome.message);
    return;
  }
  if (await _runConfigOps([signalUpsertOp(interfaceId, signal, topic)], 'interfaces')) return;
  await _updateSignalLegacy(iface, originalName, signal, topic);
}

/** Pre-ops route of a signal edit: the container array, edited on the snapshot, PUT as a whole. */
async function _updateSignalLegacy(
  iface: ConnectInterface,
  originalName: string,
  signal: ConnectInterfaceSignal,
  topic?: string,
): Promise<void> {
  await updateInterface(iface.id, _signalContainerPatch(iface, topic,
    s => s.map(entry => (entry.name === originalName ? signal : entry))));
}

/** Remove a signal from an interface — from `topic`'s own list when given, else from the flat one. */
export async function removeSignal(interfaceId: string, name: string, topic?: string): Promise<void> {
  await removeSignals(interfaceId, [{ name, ...(topic !== undefined ? { topic } : {}) }]);
}

/**
 * Remove several signals of one interface in ONE write (bulk delete): one `signal.remove` per entry
 * in one atomic batch; an older CONNECT gets the edited container arrays in one PUT as before.
 */
export async function removeSignals(
  interfaceId: string,
  entries: ReadonlyArray<{ name: string; topic?: string }>,
): Promise<void> {
  if (entries.length === 0) return;
  const iface = _ifaceOrThrow(interfaceId);
  const ops: ConnectConfigOp[] = entries.map(e => ({
    op: 'signal.remove', interfaceId, name: e.name, ...(e.topic !== undefined ? { topic: e.topic } : {}),
  }));
  if (await _runConfigOps(ops, 'interfaces')) return;
  const flat = new Set(entries.filter(e => e.topic === undefined).map(e => e.name));
  const byTopic = new Map<string, Set<string>>();
  for (const e of entries) {
    if (e.topic === undefined) continue;
    if (!(iface.topics ?? []).some(t => t.topic === e.topic)) {
      throw new Error(`Interface '${iface.id}' has no topic '${e.topic}'`);
    }
    const set = byTopic.get(e.topic) ?? new Set<string>();
    set.add(e.name);
    byTopic.set(e.topic, set);
  }
  const patch: Partial<ConnectInterface> = {};
  if (flat.size > 0) patch.signals = (iface.signals ?? []).filter(s => !flat.has(s.name));
  if (byTopic.size > 0) {
    patch.topics = (iface.topics ?? []).map((t) => {
      const drop = byTopic.get(t.topic);
      return drop ? { ...t, signals: (t.signals ?? []).filter(s => !drop.has(s.name)) } : t;
    });
  }
  await updateInterface(interfaceId, patch);
}

/** Switch historian recording of one signal (`signal.upsert{record}`; the pre-ops route PUTs the container). */
export async function setSignalRecord(
  interfaceId: string,
  name: string,
  record: boolean,
  topic?: string,
): Promise<void> {
  const iface = _ifaceOrThrow(interfaceId);
  const op: ConnectConfigOp = {
    op: 'signal.upsert', interfaceId, name, record, ...(topic !== undefined ? { topic } : {}),
  };
  if (await _runConfigOps([op], 'interfaces')) return;
  await updateInterface(interfaceId, _signalContainerPatch(iface, topic,
    s => s.map(entry => (entry.name === name ? { ...entry, record } : entry))));
}

/**
 * THE write path of a PLC binding (plan-589 F4): set, change or remove the address of one signal in
 * one container.
 *
 * An existing entry is PATCHED, so `record`, `comment` and a `type`/`dataType` the caller did not
 * supply survive — the inspector only ever knows about address and data type. A new entry needs a
 * `type`; without one there is no wire type to register and the gateway would reject it.
 */
export async function applySignalBinding(request: SignalBindingRequest): Promise<SignalBindingOutcome> {
  const { interfaceId, topic, name } = request;
  const iface = _ifaceOrThrow(interfaceId);
  const existing = findSignalInContainer(iface, name, topic);

  if (request.remove) {
    if (!existing) return 'absent';
    await removeSignal(interfaceId, name, topic);
    return 'removed';
  }

  const address = request.protocolAddress?.trim() ?? '';
  if (!existing && !request.type) {
    throw new Error(`Signal '${name}' does not exist on '${interfaceId}' — a wire type is required to create it`);
  }
  // plan-2025 F10 (matrix B2): a PATCH of exactly the fields the caller knows — `record`, `comment`
  // and the OPC UA acquisition fields stay as the gateway has them, whatever this tab's snapshot says.
  const commit = await _runConfigOps([{
    op: 'signal.upsert',
    interfaceId,
    ...(topic !== undefined ? { topic } : {}),
    name,
    protocolAddress: address,
    addressMode: 'overwrite',
    ...(request.type ? { type: request.type } : {}),
    ...(request.dataType !== undefined ? { dataType: request.dataType } : {}),
    ...(!existing ? { record: false } : {}),
  }], 'interfaces');
  if (commit) {
    const outcome = commit.results[0]?.outcome;
    return outcome === 'created' ? 'added' : outcome === 'updated' || outcome === 'unchanged' ? 'updated' : existing ? 'updated' : 'added';
  }

  if (existing) {
    const next: ConnectInterfaceSignal = {
      ...existing,
      protocolAddress: address,
      ...(request.type ? { type: request.type } : {}),
      ...(request.dataType !== undefined ? { dataType: request.dataType } : {}),
    };
    await updateSignal(interfaceId, name, next, topic);
    return 'updated';
  }

  if (!request.type) {
    throw new Error(`Signal '${name}' does not exist on '${interfaceId}' — a wire type is required to create it`);
  }
  await addSignal(interfaceId, {
    name,
    protocolAddress: address,
    type: request.type,
    ...(request.dataType ? { dataType: request.dataType } : {}),
    record: false,
  }, topic);
  return 'added';
}

/**
 * Validate a protocol address server-side (`POST /signals/validate`) using the same parsers the
 * worker runs at connect time. Returns `null` when the gateway does not support the endpoint
 * (older gateway → the dialog silently skips live validation).
 */
export async function validateSignalAddress(
  interfaceType: ConnectInterfaceType | string,
  protocolAddress: string,
  dataType?: string,
  signalType?: string,
): Promise<SignalValidationResult | null> {
  try {
    return await _fetchJson<SignalValidationResult>('/signals/validate', {
      method: 'POST',
      body: JSON.stringify({ interfaceType, protocolAddress, dataType, signalType }),
    });
  } catch {
    return null; // endpoint missing (404 on older gateways) or network hiccup — never block the dialog
  }
}

/**
 * A lost / unconfirmed apply: get its RESULT back by operation id (plan-2025 P7 review fix 2). CONNECT
 * answers a repeated apply with the same id with the remembered first outcome — including the commit's
 * `storeRevision` / `instance`, which is what step 2 must be based on. The current revision of a GET
 * is never a substitute: a write by someone else after the rename would be silently overwritten.
 */
async function _recoverRename(progress: SignalRenameProgress): Promise<RenameStep | { kind: 'rerun' }> {
  const status = await fetchSignalRenameStatus(progress.operationId);
  if (status === null) return { kind: 'unconfirmed', progress };
  if (status === 'rejected') return { kind: 'rerun' };
  if (!progress.renameRevision) return { kind: 'unverified' };
  // committed / pending / failed-after-persist / unknown: ask for the result under the same id.
  // `unknown` = CONNECT forgot the id (or never saw it): a replay with the old revision either runs
  // for the first time (configuration unchanged — a legitimate first apply) or is refused.
  const replay = await renameSignal(progress.from, progress.to, progress.renameRevision, false, progress.operationId);
  if (replay.kind === 'ok' && replay.result?.status === 'committed') {
    const storeRevision = _renameStoreRevision(replay.result);
    if (!storeRevision && _connectState._opsSupport !== false) return { kind: 'unverified' };
    return { kind: 'committed', progress: { ...progress, committed: true, storeRevision } };
  }
  if (replay.kind === 'error') return { kind: 'unconfirmed', progress };
  // failed-after-persist (renamed, no revision of the commit), revision-mismatch (the id's result is
  // gone and the configuration moved on), anything else: the outcome cannot be tied to a revision.
  return { kind: 'unverified' };
}

/** Step 1: rename (or confirm a rename) by operation id. Throws on a definite refusal. */
async function _renameStep(
  from: string,
  to: string,
  resume: SignalRenameProgress | null | undefined,
): Promise<RenameStep> {
  if (resume && !resume.committed) {
    // The answer of an earlier apply got lost: get its result back.
    const recovered = await _recoverRename(resume);
    if (recovered.kind !== 'rerun') return recovered;
    // Rejected: the rename did not happen. Run it again under a NEW id (CONNECT remembers the refusal).
  }
  const operationId = _newOperationId();

  const preview = await renameSignal(from, to, null, true);
  if (preview.kind === 'unsupported') return { kind: 'unsupported' };
  if (preview.kind !== 'ok') throw new Error(_renameRefusal(preview, to));
  // A 200 that is not the rename contract (a proxy page, an SPA fallback) is not a rename route.
  if (preview.result?.status !== 'preview' || typeof preview.result.renameRevision !== 'string') return { kind: 'unsupported' };
  const pending: SignalRenameProgress = {
    operationId, from, to, renameRevision: preview.result.renameRevision, committed: false, storeRevision: null,
  };
  const applied = await renameSignal(from, to, pending.renameRevision, false, operationId);
  if (applied.kind === 'ok' && applied.result?.status !== 'committed') {
    throw new Error('Rename failed: CONNECT gave no commit answer.');
  }
  if (applied.kind === 'ok') {
    const storeRevision = _renameStoreRevision(applied.result);
    // A write core without the commit's revision cannot be given a safe base for step 2.
    if (!storeRevision && _connectState._opsSupport !== false) {
      await fetchInterfaces();
      return { kind: 'committed', progress: { ...pending, committed: true, storeRevision: null } };
    }
    return { kind: 'committed', progress: { ...pending, committed: true, storeRevision } };
  }
  if (applied.kind === 'failed-after-persist') {
    // Persisted; only the live hand-over in the gateway did not finish. Renamed, but without the
    // commit's revision: step 2 is left to the user (Retry on the reloaded configuration).
    await fetchInterfaces();
    return { kind: 'committed', progress: { ...pending, committed: true, storeRevision: null } };
  }
  if (applied.kind === 'error') {
    // The answer got lost: get the result back by operation id, never by reading the current state.
    const recovered = await _recoverRename(pending);
    if (recovered.kind === 'rerun') throw new Error(`Rename failed: ${applied.message}`);
    return recovered;
  }
  throw new Error(_renameRefusal(applied, to));
}

/**
 * Save the signal dialog (plan-2025 F10): add, edit, or rename-and-edit. Throws on an outright
 * failure (nothing saved); returns `renamed-not-saved` / `rename-unconfirmed` for the two resumable
 * in-between states and `rename-unverified` when the rename's result cannot be recovered.
 */
export async function saveSignalFromDialog(request: SignalDialogSaveRequest): Promise<SignalDialogSaveOutcome> {
  const { interfaceId, topic, originalName, signal, resume } = request;
  if (originalName === null) {
    await addSignal(interfaceId, signal, topic);
    return { kind: 'saved' };
  }
  if (originalName === signal.name && !resume) {
    await updateSignal(interfaceId, originalName, signal, topic);
    return { kind: 'saved' };
  }

  const from = resume?.from ?? originalName;
  const to = signal.name;
  let progress: SignalRenameProgress;
  // A Retry after a failed step 2 (committed, no store revision): the user's own decision on the
  // configuration they now see — the one case where the shown revision is the base.
  let userRetry = false;
  if (resume?.committed && resume.to === to) {
    progress = resume;
    userRetry = true;
  } else {
    const step = await _renameStep(from, to, resume?.to === to ? resume : null);
    if (step.kind === 'unsupported') {
      // A CONNECT without the rename route: the pre-rename behaviour (the entry is replaced).
      await _updateSignalLegacy(_ifaceOrThrow(interfaceId), from, signal, topic);
      return { kind: 'saved' };
    }
    if (step.kind === 'unconfirmed') {
      return {
        kind: 'rename-unconfirmed', progress: step.progress,
        message: `CONNECT has not confirmed the rename to '${to}' yet. Your input is kept — press Retry.`,
      };
    }
    if (step.kind === 'unverified') {
      try { await fetchInterfaces(); } catch { /* the message still applies */ }
      return {
        kind: 'rename-unverified', progress: null,
        message: `CONNECT can no longer tell what became of the rename to '${to}', so your other changes were NOT saved. `
          + 'The configuration has been reloaded — check whether the signal is renamed, then save again.',
      };
    }
    progress = step.progress;
  }

  if (!userRetry && !progress.storeRevision && _connectState._opsSupport !== false) {
    // Renamed, but CONNECT did not say on which revision: no automatic step 2 (it could overwrite a
    // write that came after the rename). The draft stays; Retry is on the reloaded configuration.
    return {
      kind: 'renamed-not-saved', progress,
      message: `Renamed to '${to}' — other changes not saved: CONNECT did not report the revision of the rename. `
        + 'The configuration has been reloaded — check it and press Retry.',
    };
  }

  // Step 2: the other fields, under the new name.
  try {
    const op = signalUpsertOp(interfaceId, signal, topic);
    const commit = await _runConfigOps([op], progress.storeRevision ? { explicit: progress.storeRevision } : 'interfaces');
    if (!commit) await _updateSignalLegacy(_ifaceOrThrow(interfaceId), to, signal, topic);
    return { kind: 'saved' };
  } catch (err) {
    // The conflict path reloaded the interfaces; a Retry is based on what is shown now.
    const next: SignalRenameProgress = { ...progress, storeRevision: null };
    return {
      kind: 'renamed-not-saved', progress: next,
      message: `Renamed to '${to}' — other changes not saved: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Send a preview's batch on the preview's own base. Throws {@link ConnectConfigPlanStaleError} (nothing
 * sent) when the base is not current, {@link ConnectConfigLimitError} over CONNECT's limits, and
 * {@link CONNECT_OPS_REQUIRED_MESSAGE} on a gateway without the write core.
 */
async function _applyPlanOps(base: ConnectConfigPlanBase | undefined, ops: ConnectConfigOp[]): Promise<ConnectConfigOpsCommit> {
  if (!isConnectConfigPlanCurrent(base)) throw new ConnectConfigPlanStaleError();
  if (ops.length === 0) {
    return { outcome: 'unchanged', revision: base!.revision!.revision, instance: base!.revision!.instance, results: [], warnings: [] };
  }
  const commit = await _runConfigOps(ops, { explicit: base!.revision });
  if (!commit) throw new Error(CONNECT_OPS_REQUIRED_MESSAGE);
  return commit;
}

/** Run a controller browse for "Fill addresses from controller" and plan the fill (writes nothing). */
export async function planFillAddressesFromController(
  interfaceId: string,
  model: readonly ModelPlcSignal[],
): Promise<FillAddressPlan> {
  const iface = _ifaceOrThrow(interfaceId);
  // Gateway and epoch are held before the browse: the plan is never built on another gateway's answer.
  const before = _configTarget();
  const run = await _discoverBound(interfaceId);
  if (run.stale || !_isConfigTarget(before)) throw new ConnectConfigPlanStaleError();
  const discovered = _store.getSnapshot().discoveredSignals;
  if (discovered.length > 0 && discovered.every(d => d.contract !== 'current')) {
    throw new Error('This CONNECT does not report symbol keys for browsed signals — update CONNECT to fill addresses from the controller.');
  }
  // The interface list and its revision are read together: the plan is based on exactly this state.
  const base = getConnectConfigPlanBase();
  const snap = _store.getSnapshot();
  const plan = planFillAddresses({
    iface: snap.interfaces.find(i => i.id === interfaceId) ?? iface,
    model,
    discovered,
    otherInterfaces: snap.interfaces.filter(i => i.id !== interfaceId),
    schema: getSignalSchema(iface.type),
  });
  return { ...plan, base, limitError: configOpsLimitError(fillAddressOps(plan)) };
}

/** Write a fill plan: ONE batch of `signal.upsert{fillEmpty}`, on the revision the plan was computed on. */
export async function applyFillAddresses(plan: FillAddressPlan): Promise<ConnectConfigOpsCommit> {
  return _applyPlanOps(plan.base, fillAddressOps(plan));
}

/**
 * Plan an address table import (writes nothing): parse result + interface + options → per-row
 * verdicts, with the gateway's own address parser run on every row it can check. A table that
 * absurdly large (see `CONNECT_IMPORT_MAX_RAW_ROWS`) is refused BEFORE the per-row check ({@link ConnectConfigLimitError}); CONNECT's batch limits apply to the batch built from the writing rows (`limitError`).
 */
export async function planAddressTableImportFor(
  interfaceId: string,
  table: ParsedAddressTable,
  options: AddressImportOptions,
  model: readonly ModelPlcSignal[] = [],
): Promise<AddressImportPlan> {
  // Input protection only: raw rows are NOT a batch measure (unchanged / kept / rejected rows write
  // nothing). The real CONNECT limits are checked on the batch that is actually built, before sending.
  const rowLimit = rawRowLimitError(table.rows.length);
  if (rowLimit) throw new ConnectConfigLimitError(rowLimit);
  // The interface list and its revision are read together, before the (async) per-row check.
  const base = getConnectConfigPlanBase();
  const snap = _store.getSnapshot();
  const iface = _ifaceOrThrow(interfaceId);
  const otherInterfaces = snap.interfaces.filter(i => i.id !== interfaceId);
  const schema = getSignalSchema(iface.type);
  const pending = rowsToValidate(table, iface, schema, options);
  const validation = new Map<number, SignalValidationResult | null>();
  for (let i = 0; i < pending.length; i += ADDRESS_VALIDATE_CONCURRENCY) {
    const chunk = pending.slice(i, i + ADDRESS_VALIDATE_CONCURRENCY);
    const results = await Promise.all(chunk.map(r => validateSignalAddress(iface.type, r.address, r.dataType)));
    chunk.forEach((r, k) => validation.set(r.line, results[k]));
  }
  const plan = planAddressTableImport({ table, iface, schema, options, model, validation, otherInterfaces });
  return { ...plan, base, limitError: configOpsLimitError(addressImportOps(plan)) };
}

/** Write an import plan: ONE batch of `signal.upsert`, on the revision the plan was computed on. */
export async function applyAddressTableImport(plan: AddressImportPlan): Promise<ConnectConfigOpsCommit> {
  return _applyPlanOps(plan.base, addressImportOps(plan));
}

/**
 * Push an imported tag table to CONNECT as an MQTT ProcessImage topic.
 *
 * Update-vs-New: if `targetInterfaceId` names an existing interface, the
 * interface is updated via PUT and the same-named topic is replaced (no
 * duplicate); otherwise a new MQTT interface is created via POST.
 */
export async function importTagTable(params: ImportTagTableParams): Promise<void> {
  const { tags, brokerUrl, topic } = params;
  const signals = _tagsToSignals(tags);
  const newTopic: ConnectMqttTopic = { topic, mode: 'ProcessImage', signals };

  const existing = params.targetInterfaceId
    ? _store.getSnapshot().interfaces.find(i => i.id === params.targetInterfaceId)
    : undefined;

  if (existing) {
    // plan-2025 F10 (matrix B6): one atomic batch — the broker setting and the topic as a whole.
    const ops: ConnectConfigOp[] = [];
    if (existing['brokerUrl'] !== brokerUrl) ops.push({ op: 'interface.patch', interfaceId: existing.id, patch: { brokerUrl } });
    ops.push({ op: 'container.replace', interfaceId: existing.id, topicConfig: newTopic });
    if (await _runConfigOps(ops, 'interfaces')) return;
    // Replace the same-named topic in place; keep all other topics untouched.
    const prevTopics = existing.topics ?? [];
    const topics = prevTopics.some(t => t.topic === topic)
      ? prevTopics.map(t => (t.topic === topic ? newTopic : t))
      : [...prevTopics, newTopic];
    await updateInterface(existing.id, { brokerUrl, topics });
  } else {
    await addInterface({
      type: 'MQTT',
      enabled: true,
      brokerUrl,
      topics: [newTopic],
    } as Omit<ConnectInterface, 'id' | 'signals'>, params.preparedContext);
  }
}

/**
 * Push an imported tag table onto an existing **S7** interface as its flat
 * `signals` list (no MQTT topic, no broker). Used for TIA `.sdf` / csv symbol
 * tables whose addresses are process-image / flag addresses (`%Q…`, `%M…`,
 * `%I…`) read directly by the CONNECT S7 worker.
 *
 * REPLACING and idempotent: the complete `signals` array is sent via
 * `updateInterface` (which merges onto the current interface and PUTs the whole
 * object), so a re-import replaces the previous signals rather than accumulating.
 * The wire type (direction + value kind) is derived from the address area exactly
 * as for the MQTT path, so import and gateway agree on direction.
 */
export async function importS7TagTable(interfaceId: string, tags: S7Tag[]): Promise<void> {
  const signals = _tagsToSignals(tags);
  // plan-2025 F10 (matrix B6): replacing semantics stay, as the one container op of the write core.
  if (await _runConfigOps([{ op: 'container.replace', interfaceId, signals }], 'interfaces')) return;
  await updateInterface(interfaceId, { signals });
}

/** Run a PLCSIM browse through the shared discovery action and keep the tags. */
async function _discoverPlcTags(interfaceId: string): Promise<DiscoveredPlcTag[]> {
  const run = await _discoverBound(interfaceId);
  if (run.stale) throw new ConnectConfigPlanStaleError();
  const tags: DiscoveredPlcTag[] = _store.getSnapshot().discoveredSignals.map(s => ({
    // plan-2025 F8: the symbol key is the tag name the PLC spells; legacy gateways only had browsePath.
    tag: s.symbolKey || s.browsePath || s.protocolAddress,
    direction: s.direction,
    dataType: s.dataType,
  }));
  _autoMapDiscovery.set(interfaceId, tags);
  return tags;
}

/** Match without touching `autoMapBusy`; `rediscover` runs a fresh PLCSIM browse. */
async function _autoMapReport(
  interfaceId: string,
  model: readonly ModelPlcSignal[],
  rediscover: boolean,
): Promise<AutoMapReport> {
  const iface = _store.getSnapshot().interfaces.find(i => i.id === interfaceId);
  if (!iface) throw new Error(`Interface '${interfaceId}' not found`);
  const protocol = autoMapProtocolOf(iface.type);
  if (!protocol) throw new Error(`Auto-map supports S7 and PlcSimAdvanced interfaces, not '${iface.type}'`);
  let discovered: DiscoveredPlcTag[] | undefined;
  if (protocol === 'PlcSimAdvanced') {
    discovered = rediscover || !_autoMapDiscovery.has(interfaceId)
      ? await _discoverPlcTags(interfaceId)
      : _autoMapDiscovery.get(interfaceId);
  }
  const report = matchPlcSignals(model, {
    signals: iface.signals ?? [],
    discovered,
    allowWebToPlc: iface['allowWebToPlc'] === true,
    dataBlockFilter: iface.plcSimAdvanced?.dataBlockFilter,
  }, protocol);
  report.interfaceId = interfaceId;
  return report;
}

/**
 * Match the model's PLC signals against an S7 or PLCSIM Advanced interface and keep the report
 * in `autoMapReport`. PLCSIM runs a tag browse first (`startDiscovery`).
 */
export async function checkAutoMap(
  interfaceId: string,
  model: readonly ModelPlcSignal[],
): Promise<AutoMapReport> {
  _store.set({ autoMapBusy: true });
  try {
    const report = await _autoMapReport(interfaceId, model, true);
    _store.set({ autoMapReport: report });
    return report;
  } finally {
    _store.set({ autoMapBusy: false });
  }
}

/**
 * Write the model's mappable signals into the interface (merge-only) and re-check.
 *
 * PLCSIM: data blocks the process-image browse cannot see are first added to
 * `plcSimAdvanced.dataBlockFilter` (merged, never removed) and the browse is repeated. A rejected
 * PUT (409 name collision, signal limit) does not throw: its message becomes a report hint and
 * the interface list stays as the gateway has it.
 */
export async function applyAutoMap(
  interfaceId: string,
  model: readonly ModelPlcSignal[],
): Promise<AutoMapReport> {
  _store.set({ autoMapBusy: true });
  try {
    if (_connectState._opsSupport === false) return await _applyAutoMapLegacy(interfaceId, model);
    const report = await _autoMapReport(interfaceId, model, true);
    const failed = (what: string, err: unknown): AutoMapReport => {
      report.hints = [`${what} failed: ${_autoMapError(err)}`, ...report.hints];
      _store.set({ autoMapReport: report });
      return report;
    };
    const iface = _store.getSnapshot().interfaces.find(i => i.id === interfaceId);

    // plan-2025 F10 (matrix B4/B5): ONE atomic batch — the PLCSIM data block filter (merged, never
    // reduced) and a `signal.upsert{fillEmpty}` per adoptable signal. FillEmpty is the gateway's own
    // merge-only rule, so an address another writer set meanwhile is kept, not overwritten.
    const ops: ConnectConfigOp[] = [];
    let filterAdded: string[] = [];
    if (report.protocol === 'PlcSimAdvanced' && report.dataBlockFilter.length > 0) {
      const settings: PlcSimAdvancedSettings = { ...PLCSIMADVANCED_SETTINGS_DEFAULTS, ...iface?.plcSimAdvanced };
      const merged = mergeDataBlockFilter(settings.dataBlockFilter, report.dataBlockFilter);
      if (merged !== settings.dataBlockFilter) {
        ops.push({ op: 'interface.patch', interfaceId, patch: { plcSimAdvanced: { dataBlockFilter: merged } } });
        filterAdded = report.dataBlockFilter;
      }
    }
    ops.push(...legacyAdoptOps(interfaceId, report, iface?.signals ?? []));

    let written = 0;
    if (ops.length > 0) {
      let commit: ConnectConfigOpsCommit | null;
      try {
        commit = await _runConfigOps(ops, 'interfaces');
      } catch (err) {
        return failed('Apply', err);
      }
      if (!commit) return await _applyAutoMapLegacy(interfaceId, model);
      written = commit.results.filter(r => r.op === 'signal.upsert' && (r.outcome === 'created' || r.outcome === 'updated')).length;
    }

    // A widened data block filter makes more tags visible — but only to a NEW browse, after the
    // worker restarted. They are reported, not written in a second commit behind the user's back.
    const after = await _autoMapReport(interfaceId, model, filterAdded.length > 0);
    const hints = [`Applied: ${written} signal(s) added or updated, nothing removed.`];
    if (filterAdded.length > 0 && after.counts.toApply > 0) {
      hints.push(`Data block filter extended (${filterAdded.join(', ')}): ${after.counts.toApply} newly visible tag(s) — run Adopt legacy addresses again to add them.`);
    }
    after.hints = [...hints, ...after.hints];
    _store.set({ autoMapReport: after });
    return after;
  } finally {
    _store.set({ autoMapBusy: false });
  }
}

/** Pre-ops route of {@link applyAutoMap} (older CONNECT): filter PUT, re-browse, signals PUT. */
async function _applyAutoMapLegacy(
  interfaceId: string,
  model: readonly ModelPlcSignal[],
): Promise<AutoMapReport> {
  let report = await _autoMapReport(interfaceId, model, true);
  const failed = (what: string, err: unknown): AutoMapReport => {
    report.hints = [`${what} failed: ${_autoMapError(err)}`, ...report.hints];
    _store.set({ autoMapReport: report });
    return report;
  };

  if (report.protocol === 'PlcSimAdvanced' && report.dataBlockFilter.length > 0) {
    const iface = _store.getSnapshot().interfaces.find(i => i.id === interfaceId);
    const settings: PlcSimAdvancedSettings = { ...PLCSIMADVANCED_SETTINGS_DEFAULTS, ...iface?.plcSimAdvanced };
    const merged = mergeDataBlockFilter(settings.dataBlockFilter, report.dataBlockFilter);
    if (merged !== settings.dataBlockFilter) {
      try {
        await updateInterface(interfaceId, { plcSimAdvanced: { ...settings, dataBlockFilter: merged } });
      } catch (err) {
        return failed('Setting the PLCSIM data block filter', err);
      }
      report = await _autoMapReport(interfaceId, model, true);
    }
  }

  const current = _store.getSnapshot().interfaces.find(i => i.id === interfaceId)?.signals ?? [];
  const signals = buildInterfaceSignals(report, current);
  const written = report.counts.toApply;
  if (!sameSignals(signals, current)) {
    try {
      await updateInterface(interfaceId, { signals });
    } catch (err) {
      return failed('Apply', err);
    }
  }

  const after = await _autoMapReport(interfaceId, model, false);
  after.hints = [`Applied: ${written} signal(s) added or updated, nothing removed.`, ...after.hints];
  _store.set({ autoMapReport: after });
  return after;
}

/**
 * Push a parsed SEW symbol table to CONNECT as two MQTT **Json** topics.
 *
 * PLC_OUT signals land on the receive topic (CONNECT subscribes and decodes),
 * PLC_IN signals on the publish topic (CONNECT publishes the whole object every
 * `publishIntervalMs`). Both carry their `encoding` and the publish topic its
 * interval, so the gateway needs no defaults of its own.
 *
 * Update-vs-New follows {@link importTagTable}: an existing target is PUT with
 * the same-named topics replaced (other topics untouched), otherwise a new MQTT
 * interface is POSTed.
 */
export async function importSewSymbolTable(params: ImportSewSymbolTableParams): Promise<void> {
  const { rows, brokerUrl, targetInterfaceId, ...topicOptions } = params;
  const newTopics = buildJsonTopicsFromRows(rows, topicOptions) as ConnectMqttTopic[];
  if (newTopics.length === 0) return;

  const existing = targetInterfaceId
    ? _store.getSnapshot().interfaces.find(i => i.id === targetInterfaceId)
    : undefined;

  if (existing) {
    const byName = new Map(newTopics.map(t => [t.topic, t]));
    const kept = (existing.topics ?? []).map(t => byName.get(t.topic) ?? t);
    const keptNames = new Set(kept.map(t => t.topic));
    const topics = [...kept, ...newTopics.filter(t => !keptNames.has(t.topic))];
    await updateInterface(existing.id, { brokerUrl, topics });
  } else {
    await addInterface({
      type: 'MQTT',
      enabled: true,
      brokerUrl,
      topics: newTopics,
    } as Omit<ConnectInterface, 'id' | 'signals'>, params.preparedContext);
  }
}

/** Replace a UDP interface's signals, or create a disabled SEW-UDP preset interface. */
export async function importSewUdpSymbolTable(params: ImportSewUdpSymbolTableParams): Promise<void> {
  const context = connectDocumentContext();
  if (usesDocumentLease() && params.preparedContext !== context) {
    throw new Error('Create interfaces through connect.interfaceCreate for the open document.');
  }
  const { signals, targetInterfaceId, allowWebToPlc } = params;
  const snapshot = _store.getSnapshot();
  const existing = targetInterfaceId !== null
    ? snapshot.interfaces.find(i => i.id === targetInterfaceId)
    : undefined;
  if (targetInterfaceId !== null) {
    if (!existing) throw new Error(`Unknown interface "${targetInterfaceId}"`);
    if (existing.type !== 'Udp') throw new Error(`Interface "${targetInterfaceId}" is not Udp`);
  }
  const body: ConnectInterface = existing ? { ...existing, signals } : {
    id: nextInterfaceId('Udp', 'SEW-UDP'),
    type: 'Udp',
    enabled: false,
    udp: { ...UDP_SETTINGS_DEFAULTS },
    updateCycleMs: 20,
    allowWebToPlc,
    signals,
  };
  const path = existing ? `/config/interfaces/${encodeURIComponent(existing.id)}` : '/config/interfaces';
  const resp = await _gatewayFetch(`${snapshot.serverUrl}${path}`, {
    method: existing ? 'PUT' : 'POST',
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    // This import promises the gateway text, including limit codes and plain-text
    // responses, rather than the generic client's translated error copy.
    const raw = await resp.text();
    let message = raw || `HTTP ${resp.status}: ${resp.statusText}`;
    try {
      const error = JSON.parse(raw) as ConnectErrorBody;
      const details = (error.collisions ?? [])
        .map(c => `'${c.signal}' (already bound to interface '${c.existingInterfaceId}')`)
        .concat(error.details ?? []);
      message = [error.error ?? error.message ?? message, ...details].join(': ');
    } catch { /* Plain-text gateway response: keep it verbatim. */ }
    throw new Error(message);
  }
  if (existing) {
    await fetchInterfaces();
  } else {
    const created = normalizeConnectInterface(await _readGatewayJson<ConnectInterface>(resp, snapshot.serverUrl));
    _store.set(prev => ({ ...prev, interfaces: [...prev.interfaces, created] }));
    _markInterfacesWritten();
  }
}

/** Said where the group / edge node of a Sparkplug B container with bound signals may not change. */
export const SPARKPLUG_IDS_LOCKED_HINT = 'Remove the bound signals or add a new group to change the group or edge node.';

/**
 * plan-2595 review P1: the bound signals of a Sparkplug B container carry `<Group>/<EdgeNode>/…` in
 * their address. Changing the container's group or edge node leaves those addresses behind and
 * CONNECT skips them — the signals go silently dead. Null = allowed (empty container, ids unchanged,
 * not a Sparkplug container, or no Sparkplug settings in the change).
 */
export function sparkplugIdsChangeRefusal(
  current: Pick<ConnectMqttTopic, 'mode' | 'sparkplug' | 'signals'> | undefined,
  next: Pick<MqttSparkplugSettings, 'groupId' | 'edgeNodeId'> | undefined,
): string | null {
  if (!current || current.mode !== 'SparkplugB' || !next || (current.signals?.length ?? 0) === 0) return null;
  const same = (current.sparkplug?.groupId ?? '') === next.groupId && (current.sparkplug?.edgeNodeId ?? '') === next.edgeNodeId;
  return same ? null : `sparkplug-ids-locked: ${SPARKPLUG_IDS_LOCKED_HINT}`;
}

/**
 * Patch one MQTT topic's transport settings (mode / encoding / publish interval /
 * QoS / retain) on an existing interface and PUT the whole config back.
 *
 * The topic's `signals` are never touched — this is the topic editor's write
 * path, not a signal edit. Leaving the mode alone but switching the encoding is
 * therefore a one-field patch, and the round-trip through
 * `PUT /config/interfaces/{id}` carries exactly the fields CONNECT reads.
 * A Sparkplug B container is edited through `updateSparkplugContainer` (connect-sparkplug,
 * `container.replace` with the collision check); a group / edge node change of a container
 * with bound signals is refused here too ({@link sparkplugIdsChangeRefusal}).
 */
export async function updateMqttTopic(
  interfaceId: string,
  topicName: string,
  patch: Partial<Pick<ConnectMqttTopic, 'mode' | 'encoding' | 'publishIntervalMs' | 'qos' | 'retained' | 'sparkplug'>>,
): Promise<void> {
  const existing = _store.getSnapshot().interfaces.find(i => i.id === interfaceId);
  if (!existing) throw new Error(`Unknown interface "${interfaceId}"`);
  const refusal = sparkplugIdsChangeRefusal(existing.topics?.find(t => t.topic === topicName), patch.sparkplug);
  if (refusal) throw new Error(refusal);
  const current = existing.topics?.find(t => t.topic === topicName);
  if (current?.mode === 'SparkplugB' && (current.signals?.length ?? 0) > 0
    && patch.mode !== undefined && patch.mode !== 'SparkplugB') {
    throw new Error('sparkplug-mode-locked: Remove bound Sparkplug signals before changing mode.');
  }
  const topics = (existing.topics ?? []).map(t => {
    if (t.topic !== topicName) return t;
    const next: ConnectMqttTopic = { ...t, ...patch };
    // plan-2595: `sparkplug` belongs to the SparkplugB mode only — switching away drops it. For a
    // Sparkplug container CONNECT derives the topic from group / edge node on write.
    if (next.mode !== 'SparkplugB') delete next.sparkplug;
    return next;
  });
  await updateInterface(interfaceId, { topics });
}

/**
 * Push a Multi-Tab Excel import (one MQTT topic per tab) to CONNECT: the interface's `Topics` become
 * exactly the parsed topics.
 *
 * Idempotent and REPLACING (F10): topics removed in this import disappear, nothing accumulates. With
 * the write core this is ONE atomic batch ({@link multiTabImportOps}) on the revision of the interface
 * list the import was read against — a concurrent change elsewhere answers 409 instead of being
 * overwritten. Only an older CONNECT (no `/config/ops`) still gets the whole-interface PUT.
 * Push failures surface as a thrown error (F16), never a silent no-op. The caller should
 * `fetchInterfaces()` afterwards to refresh the UI.
 *
 * Precondition: the interface list should already be loaded (`fetchInterfaces()`).
 */
export async function importMultiTabTagTable(
  topics: ParsedTopic[],
  params: { interfaceId: string; brokerUrl: string; preparedContext?: number },
): Promise<void> {
  const { interfaceId, brokerUrl } = params;

  const mqttTopics: ConnectMqttTopic[] = topics.map(t => ({
    topic: t.topic,
    mode: 'ProcessImage',
    qos: 1,
    retained: true,
    signals: _topicSignalsToConfig(t),
  }));

  // The interface and the revision it was read with, held together: the batch is based on exactly this.
  const existing = _store.getSnapshot().interfaces.find(i => i.id === interfaceId);
  const base = _connectState._interfacesRevision;
  const ops = multiTabImportOps(existing, interfaceId, brokerUrl, mqttTopics);
  if (await _runConfigOps(ops, { explicit: base }, params.preparedContext)) return;

  // Older CONNECT without the write core: the complete InterfaceConfig, the whole Topics array replaces the old one.
  const body: Record<string, unknown> = {
    ...(existing ?? {}),
    id: interfaceId,
    type: 'MQTT',
    enabled: existing?.enabled ?? true,
    brokerUrl,
    topics: mqttTopics,
  };

  const resp = await _gatewayFetch(`${_store.getSnapshot().serverUrl}/config/interfaces/${interfaceId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    throw new Error(`Failed to push interface "${interfaceId}": ${await _errorMessage(resp)}`);
  }
}
