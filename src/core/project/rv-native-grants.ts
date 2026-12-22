// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { closeNativeOpening, registerNativeOpeningCloser, registerNativeRequestDiscarder } from './rv-native-opening-lifecycle';
import { NATIVE_EDIT_CONSENT_MESSAGE } from './rv-native-consent-protocol';
import { notifyNativeConsent } from './rv-native-consent-events';
import { readNativeGrantLabels, writeNativeGrantLabels } from './rv-native-grant-labels';
import { registerNativeDocumentState } from './rv-native-document-state';
import { codeFreeMainLoads, completedNativeLoads, nativeLifecycleHooks } from './rv-native-lifecycle-hooks';

/** Browser grants and document-opening state only. No viewer, UI or provenance dependencies. */
export const NATIVE_GRANTS_STORAGE_KEY = 'rv-native-grants:v1';
export const NATIVE_CONSENT_REQUIRED_MESSAGE = NATIVE_EDIT_CONSENT_MESSAGE;
export type NativeGrantStatus = 'none' | 'session' | 'always';
export interface NativeConsentRequest { requestId: string; keys: string[]; openId: number | null }
export class NativeConsentRequiredError extends Error implements NativeConsentRequest {
  readonly kind = 'consent-required';
  readonly code = 'consent-required';
  readonly requestId: string;
  readonly keys: string[];
  readonly openId: number | null;
  constructor(request: NativeConsentRequest) {
    super(NATIVE_CONSENT_REQUIRED_MESSAGE);
    this.name = 'NativeConsentRequiredError';
    this.requestId = request.requestId; this.keys = [...request.keys]; this.openId = request.openId;
  }
}
interface Opening {
  status: NativeGrantStatus;
  allowed: Set<string>;
  always: Set<string>;
  edits: Set<string>;
  mainKeys: Set<string>;
  mainLoaded?: boolean;
  cleanLoaded?: boolean;
  unknownDuringLoad?: boolean;
  restoredMain?: boolean;
  unanswered: Set<string>;
  byteKeys: Set<string>;
  commandKeys: Set<string>;
  denied: Set<string>;
  label?: string;
  requests: Map<string, NativeConsentRequest>;
  definitions: Map<string, { key: string; runtime: string; code: string; names: string[] }>;
}
type GrantStorage = Pick<Storage, 'getItem' | 'setItem'>;
const isKey = (key: unknown): key is string => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key);
const validOpenId = (id: number | null | undefined): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;

/** Storage is injected for Node tests and resolved on access in browsers (may throw). */
export class NativeGrants {
  private readonly openings = new Map<number, Opening>();
  private readonly closed = new Set<number>();
  private readonly revoked = new Set<string>();
  private serial = 0;
  constructor(private readonly storage: () => GrantStorage | undefined = () => globalThis.localStorage) {}

  listGrants(): string[] {
    try {
      const data: unknown = JSON.parse(this.storage()?.getItem(NATIVE_GRANTS_STORAGE_KEY) ?? '[]');
      return Array.isArray(data) ? [...new Set(data.filter(isKey))].filter(key => !this.revoked.has(key)).sort() : [];
    } catch { return []; }
  }
  private persist(keys: Iterable<string>): void {
    try { this.storage()?.setItem(NATIVE_GRANTS_STORAGE_KEY, JSON.stringify([...new Set(keys)].filter(isKey).sort())); }
    catch { /* A denied/quota-limited store keeps the grant confined to this opening. */ }
  }
  private opening(openId: number): Opening {
    if (!validOpenId(openId) || this.closed.has(openId)) throw this.consentRequired(openId, []);
    let state = this.openings.get(openId);
    if (!state) {
      state = { status: 'none', allowed: new Set(), always: new Set(), edits: new Set(), mainKeys: new Set(),
        unanswered: new Set(), byteKeys: new Set(), commandKeys: new Set(), denied: new Set(), requests: new Map(), definitions: new Map() };
      this.openings.set(openId, state);
      if (completedNativeLoads.has(openId) && codeFreeMainLoads.has(openId)) {
        state.status = 'session'; state.cleanLoaded = true;
      }
    }
    return state;
  }
  /** Text for the dialog only; this never admits a key. */
  rememberCode(openId: number, key: string, runtime: string, code: string, names: readonly string[] = []): void {
    if (validOpenId(openId) && !this.closed.has(openId)) {
      const state = this.opening(openId);
      state.definitions.set(key, { key, runtime, code, names: [...new Set([...state.definitions.get(key)?.names ?? [], ...names])] });
    }
  }
  /** A closed opening can never mint another execution token, including from content evidence. */
  isOpen(openId: number | null | undefined): openId is number {
    return validOpenId(openId) && !this.closed.has(openId);
  }
  /** Read-only decision: no admission, pending request or origin-dependent exception. */
  isGranted(openId: number | null | undefined, key: string): boolean {
    if (!validOpenId(openId) || this.closed.has(openId) || !isKey(key)) return false;
    return this.listGrants().includes(key) || !!this.openings.get(openId)?.allowed.has(key);
  }
  /** A request is data only: answering it never resumes an execution. */
  consentRequired(openId: number | null | undefined, keys: readonly string[], requestedByCommand = false): NativeConsentRequiredError {
    const id = validOpenId(openId) ? openId : null;
    const unique = [...new Set(keys)].sort();
    const state = id === null || this.closed.has(id) ? undefined : this.opening(id);
    // Presentation metadata belongs only to this opening, never to storage or the wire request.
    const newCommand = requestedByCommand && !!state && unique.some(key => !state.commandKeys.has(key));
    if (requestedByCommand) for (const key of unique) state?.commandKeys.add(key);
    const signature = JSON.stringify(unique);
    let request = state?.requests.get(signature);
    const newRequest = !request;
    if (!request) {
      request = { requestId: `native-consent:${++this.serial}`, keys: unique, openId: id };
      state?.requests.set(signature, request);
    }
    if (newRequest || newCommand) notifyNativeConsent();
    return new NativeConsentRequiredError(request);
  }
  admitFromBytes(openId: number, keys: readonly string[], mainDocument = false): void {
    const state = this.opening(openId), durable = new Set(this.listGrants());
    const firstMainLoad = mainDocument && !state.mainLoaded && !codeFreeMainLoads.has(openId);
    if (firstMainLoad) state.mainLoaded = true;
    for (const key of keys) {
      if (!isKey(key)) throw new Error('Invalid native consent key');
      state.byteKeys.add(key);
      if (!completedNativeLoads.has(openId) && !durable.has(key)) {
        state.unknownDuringLoad = true;
      }
      if (firstMainLoad) state.mainKeys.add(key);
      if (durable.has(key)) { state.allowed.add(key); state.unanswered.delete(key); }
      else if (!state.allowed.has(key) && !state.denied.has(key)) state.unanswered.add(key);
    }
    // Reopening a fully remembered model also restores permission for its direct edits.
    if (firstMainLoad && state.status === 'none' && keys.length > 0 && state.unanswered.size === 0
        && !state.unknownDuringLoad && keys.every(key => durable.has(key))) {
      state.status = 'always'; state.restoredMain = true;
    }
    notifyNativeConsent();
  }
  /** Scene-ready includes the initial placements. Later byte admissions never
   * create or revoke this permission, and never inherit it for their own keys. */
  completeLoadedOpening(openId: number): void {
    if (!validOpenId(openId) || this.closed.has(openId)) return;
    const state = this.opening(openId);
    // A remembered main file cannot approve unknown children of its load.
    if (state.restoredMain && state.unknownDuringLoad) { state.status = 'none'; state.restoredMain = false; }
    if (state.status !== 'none' || state.unknownDuringLoad || state.unanswered.size || state.denied.size
        || !(state.mainLoaded || codeFreeMainLoads.has(openId))) return;
    state.status = 'session'; state.cleanLoaded = true;
    notifyNativeConsent();
  }
  admitFromEdit(openId: number, key: string): void {
    const state = this.opening(openId);
    if (!isKey(key)) throw new Error('Invalid native consent key');
    // A byte definition still awaiting an answer cannot be promoted by this writer.
    if (state.status === 'none' || state.unanswered.has(key) || state.denied.has(key)) throw this.consentRequired(openId, [key], true);
    this.revoked.delete(key);
    state.allowed.add(key);
    state.edits.add(key);
  }
  answerConsent(openId: number, answer: 'deny' | 'session' | 'always', keys: readonly string[]): void {
    const state = this.opening(openId);
    if (!['deny', 'session', 'always'].includes(answer)) throw new Error('Invalid consent answer');
    const requested = new Set([...state.requests.values()].flatMap(request => request.keys));
    const answered = keys.filter(key => isKey(key) && (state.unanswered.has(key) || requested.has(key)));
    if (!answered.length) return;
    const editingAnswer = answered.some(key => state.mainKeys.has(key) || !state.unanswered.has(key));
    for (const key of answered) {
      state.unanswered.delete(key);
      if (answer === 'deny') state.denied.add(key); else state.denied.delete(key);
      if (answer !== 'deny') { this.revoked.delete(key); state.allowed.add(key); }
    }
    const answeredKeys = new Set(answered);
    for (const [signature, request] of [...state.requests]) {
      const remaining = request.keys.filter(key => !answeredKeys.has(key));
      if (remaining.length === request.keys.length) continue;
      state.requests.delete(signature);
      if (remaining.length) state.requests.set(JSON.stringify(remaining), {
        requestId: `native-consent:${++this.serial}`, keys: remaining, openId,
      });
    }
    if (answer !== 'deny') {
      // A later byte dialog grants its own keys, never durability to session
      // edits. Only the main document's answer, an explicit edit request or
      // empty creation does that.
      if (state.status === 'none') state.status = 'session';
      if (answer === 'always') {
        for (const key of answered) state.always.add(key);
        if (editingAnswer) state.status = 'always';
        this.persist([...this.listGrants(), ...answered]); this.labelKeys(state, answered);
      }
    }
    notifyNativeConsent();
  }
  /** Presentation only; review is the explicit way to ask again after Don't run. */
  describeOpening(openId: number, label: string): void { this.opening(openId).label = label; }
  reviewConsent(openId: number): void {
    if (!validOpenId(openId) || this.closed.has(openId)) return;
    const state = this.opening(openId);
    for (const key of state.denied) state.unanswered.add(key);
    state.denied.clear();
    notifyNativeConsent();
  }
  private labelKeys(state: Opening, keys: readonly string[]): void {
    const labels = readNativeGrantLabels(this.storage);
    const at = Date.now();
    for (const key of keys) labels[key] = { label: state.label ?? labels[key]?.label ?? 'Model', at };
    writeNativeGrantLabels(this.storage, labels);
  }
  grantLabels() { return readNativeGrantLabels(this.storage); }
  markNewEmptyModel(openId: number): void { this.opening(openId).status = 'always'; }
  onSaved(openId: number): void {
    const state = this.openings.get(openId);
    if (state) {
      const candidates = new Set([...state.always, ...(state.status === 'always' || state.cleanLoaded ? state.edits : [])]);
      const keys = [...candidates].filter(key => state.allowed.has(key) && !state.unanswered.has(key)
        && !state.denied.has(key) && !this.revoked.has(key));
      if (!keys.length) return;
      this.persist([...this.listGrants(), ...keys]); this.labelKeys(state, keys); notifyNativeConsent();
    }
  }
  closeOpening(openId: number): void { this.openings.delete(openId); this.closed.add(openId); notifyNativeConsent(); }
  /** Host loss discards requests; it never grants or resumes anything. */
  discardRequests(openId: number): void {
    const state = this.openings.get(openId);
    if (state) {
      for (const key of [...state.unanswered, ...[...state.requests.values()].flatMap(r => r.keys)]) state.denied.add(key);
      state.requests.clear(); notifyNativeConsent();
    }
  }
  revokeGrant(key: string): void {
    this.revoked.add(key);
    this.persist(this.listGrants().filter(k => k !== key));
    // Existing opening snapshots keep their permission. Only future openings
    // consult the revoked durable list; saving must not silently restore it.
    const labels = readNativeGrantLabels(this.storage); delete labels[key];
    writeNativeGrantLabels(this.storage, labels); notifyNativeConsent();
  }
  /** Copies for the dialog/settings host; callers cannot mutate state. */
  inspectOpening(openId: number) {
    const state = this.openings.get(openId);
    return { status: state?.status ?? 'none', allowed: [...state?.allowed ?? []],
      definitions: [...state?.definitions.values() ?? []].map(value => ({ ...value, names: [...value.names] })),
      denied: [...state?.denied ?? []], unanswered: [...state?.unanswered ?? []],
      byteKeys: [...state?.byteKeys ?? []], commandKeys: [...state?.commandKeys ?? []],
      requests: [...state?.requests.values() ?? []].map(r => ({ ...r, keys: [...r.keys] })) };
  }
}

export const nativeGrants = new NativeGrants();
nativeLifecycleHooks.loaded = openId => nativeGrants.completeLoadedOpening(openId);
registerNativeOpeningCloser(openId => nativeGrants.closeOpening(openId));
registerNativeRequestDiscarder(openId => nativeGrants.discardRequests(openId));
registerNativeDocumentState((openId, intent) => {
  if (intent === 'saved') nativeGrants.onSaved(openId);
  else if (!nativeGrants.inspectOpening(openId).unanswered.length) nativeGrants.markNewEmptyModel(openId);
});
export const admitFromBytes = (openId: number, keys: readonly string[], mainDocument = false) => nativeGrants.admitFromBytes(openId, keys, mainDocument);
export const admitFromEdit = (openId: number, key: string) => nativeGrants.admitFromEdit(openId, key);
export const answerConsent = (openId: number, answer: 'deny' | 'session' | 'always', keys: readonly string[]) => nativeGrants.answerConsent(openId, answer, keys);
export const markNewEmptyModel = (openId: number) => nativeGrants.markNewEmptyModel(openId);
export const onSaved = (openId: number) => nativeGrants.onSaved(openId);
export const closeOpening = closeNativeOpening;
export const revokeGrant = (key: string) => nativeGrants.revokeGrant(key);
export const listGrants = () => nativeGrants.listGrants();
