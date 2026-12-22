// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Shared consent storage and serialized UI requests. Answers deliberately have no command/MCP entry. */
import { useSyncExternalStore } from 'react';
import type { CodeOpening } from '../engine/rv-script-trust';
import { readLocalStorage, removeLocalStorage, writeLocalStorage } from '../rv-safe-storage';

// Keep the version-1 table: old project records remain readable only by the
// project adapter. New records use explicit project: / script-origin: keys.
const STORAGE_KEY = 'rv-project-code-consent';
export interface CodeConsentRecord { v: number; decision: 'granted' | 'denied'; at: number }
type Table = Record<string, CodeConsentRecord>;
let session: Record<string, CodeConsentRecord | null> = {};
let cleared = false;
// Unknown sources have no identity beyond this opening (plugins 5a, D-Dialog).
let openingDecisions = new WeakMap<CodeOpening, Map<string, boolean>>();
const unknownProject = (key: string) => key.startsWith('project:unknown:');

export function consentOrigin(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch { return null; }
}
const listeners = new Set<() => void>();
let revision = 0;
export function subscribeCodeConsent(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
function emit(): void { revision++; for (const cb of listeners) cb(); }
export function useCodeConsentRevision(): number {
  return useSyncExternalStore(subscribeCodeConsent, () => revision, () => revision);
}
function table(): Table {
  let stored: Table = {};
  try {
    const raw: unknown = JSON.parse(readLocalStorage(STORAGE_KEY) ?? '{}');
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) stored = raw as Table;
  } catch { /* disabled or corrupt storage */ }
  const result = Object.assign(Object.create(null) as Table, cleared ? {} : stored);
  for (const [key, value] of Object.entries(session)) {
    if (value === null) delete result[key]; else result[key] = value;
  }
  return result;
}
export function codeConsent(key: string, legacyKey?: string): 'granted' | 'denied' | null {
  const records = table();
  // A newer/corrupt canonical record must not fall back to an old grant.
  const record = Object.hasOwn(records, key) ? records[key] : legacyKey ? records[legacyKey] : undefined;
  if (record?.decision === 'granted' && (unknownProject(key) || key === 'script-origin:unknown')) return null;
  return record?.v === 1 && (record.decision === 'granted' || record.decision === 'denied')
    ? record.decision : null;
}
export function setCodeConsent(key: string, granted: boolean): void {
  if (unknownProject(key) || key === 'script-origin:unknown') return;
  session = { ...session, [key]: { v: 1, decision: granted ? 'granted' : 'denied', at: Date.now() } };
  writeLocalStorage(STORAGE_KEY, JSON.stringify(table()));
  emit();
}
export function resetCodeConsent(key?: string): void {
  if (!key || unknownProject(key)) openingDecisions = new WeakMap();
  if (key) session = { ...session, [key]: null };
  else { session = {}; cleared = true; }
  if (key) writeLocalStorage(STORAGE_KEY, JSON.stringify(table()));
  else removeLocalStorage(STORAGE_KEY);
  emit();
}
/** Project resets retain script-origin choices, including during legacy migration. */
export function resetProjectConsentRecords(): void {
  openingDecisions = new WeakMap();
  for (const key of Object.keys(table())) {
    if (!key.startsWith('script-origin:')) session[key] = null;
  }
  writeLocalStorage(STORAGE_KEY, JSON.stringify(table()));
  emit();
}

export interface ProjectConsentDetails {
  kind: 'project'; key: string; projectId: string; projectName: string; scriptRef: string;
  opening?: CodeOpening;
}
export interface ScriptConsentDetails {
  kind: 'script'; key: string; origin: string | null; count: number;
  /** Load identity; an answer never survives a document switch. */
  scope: object;
  connected?: boolean;
}
export interface LiveAttachConsentDetails { kind: 'live-attach'; key: string; scope: object }
export type LiveAttachAnswer = boolean | 'stop';
/** Core capabilities shared by independent script and connection plugins. */
export interface LiveAttachState { interfaceActive: boolean; connectStream: boolean }
export interface ScriptLiveController { stop(): void; allowLive(): void }
type Details = ProjectConsentDetails | ScriptConsentDetails | LiveAttachConsentDetails;
export type PendingCodeConsent = Details & { id: number };
export type ScriptBoot = { owner: object | null; settled: Promise<unknown> };
interface Entry {
  // Bind only startup prompts to their viewer (plugins 5a, D-bootq-per-viewer).
  owner?: object;
  request: PendingCodeConsent;
  promise: Promise<LiveAttachAnswer>;
  resolve: (allow: LiveAttachAnswer) => void;
  /** Undefined once an ordinary UI caller owns the shared request. */
  waiters?: Set<object>;
}
const queue: Entry[] = [];
type HostKind = 'project' | 'script';
const hosts = new Set<{ kind: HostKind; viewer?: object | null }>();
function hasHost(kind: HostKind, owner?: object): boolean {
  for (const h of hosts) if (h.kind === kind && (!owner || h.viewer === owner)) return true;
  return false;
}
let nextId = 0;
export function pendingCodeConsent(viewer?: object | null): PendingCodeConsent | null {
  const entry = queue[0];
  return entry && (!entry.owner || entry.owner === viewer) ? entry.request : null;
}
export function isCodeConsentOpen(): boolean { return queue.length > 0; }

function cancelWhere(matches: (request: PendingCodeConsent, owner?: object) => boolean): void {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (matches(queue[i].request, queue[i].owner)) queue.splice(i, 1)[0].resolve(false);
  }
  emit();
}
export function cancelScriptCodeConsent(scope: object): void {
  cancelWhere(r => r.kind !== 'project' && r.scope === scope);
}
export function cancelLiveAttachCodeConsent(scope: object, kind: keyof LiveAttachState): void {
  cancelWhere(r => r.kind === 'live-attach' && r.scope === scope && r.key === `live-attach:${kind}`);
}
/** A Keep answer also covers starts waiting for those already-running documents. */
export function completeConnectedScriptConsent(scope: object, documentKeys: ReadonlySet<string>): void {
  for (let i = queue.length - 1; i >= 0; i--) {
    const request = queue[i].request;
    if (request.kind === 'script' && request.connected && request.scope === scope && documentKeys.has(request.key)) {
      queue.splice(i, 1)[0].resolve(true);
    }
  }
  emit();
}
export function registerCodeConsentHost(kind: HostKind, viewer?: object | null): () => void {
  const host = { kind, viewer };
  hosts.add(host);
  return () => {
    if (!hosts.delete(host)) return;
    cancelWhere((r, owner) => (r.kind === 'live-attach' ? 'script' : r.kind) === kind
      && (!owner || owner === viewer) && !hasHost(kind, owner));
  };
}
export function requestCodeConsent(details: ProjectConsentDetails | ScriptConsentDetails, signal?: AbortSignal, boot?: ScriptBoot): Promise<boolean>;
export function requestCodeConsent(details: LiveAttachConsentDetails, signal?: AbortSignal): Promise<LiveAttachAnswer>;
export function requestCodeConsent(details: Details, signal?: AbortSignal, boot?: ScriptBoot): Promise<LiveAttachAnswer> {
  const owner = boot?.owner ?? undefined;
  if (signal?.aborted || (boot && (!owner || details.kind !== 'script' || details.connected))) return Promise.resolve(false);
  if (details.kind === 'project' && details.opening?.closed) return Promise.resolve(false);
  const decided = details.kind === 'live-attach' || (details.kind === 'script' && (details.connected || !details.origin))
    ? null : codeConsent(details.key);
  if (decided && (details.kind === 'project' || decided === 'granted')) return Promise.resolve(decided === 'granted');
  if (details.kind === 'project' && details.opening && unknownProject(details.key)) {
    const answer = openingDecisions.get(details.opening)?.get(details.key);
    if (answer !== undefined) return Promise.resolve(answer);
  }
  if (!boot && !hasHost(details.kind === 'project' ? 'project' : 'script')) return Promise.resolve(false);
  const existing = queue.find(e => e.owner === owner && e.request.kind === details.kind && e.request.key === details.key
    && (details.kind === 'project'
      ? e.request.kind === 'project' && e.request.opening === details.opening
      : e.request.kind !== 'project' && e.request.scope === details.scope)
    && (details.kind !== 'script' || (e.request.kind === 'script' && !!e.request.connected === !!details.connected)));
  if (existing) {
    if (existing.request.kind === 'script' && details.kind === 'script') {
      existing.request = { ...existing.request, count: existing.request.count + details.count };
      emit();
    }
    return waitForConsent(existing, signal);
  }
  let resolve!: (allow: LiveAttachAnswer) => void;
  const promise = new Promise<LiveAttachAnswer>(r => { resolve = r; });
  const entry: Entry = { owner, request: { ...details, id: ++nextId }, promise, resolve, waiters: new Set() };
  queue.push(entry);
  if (boot) {
    // Deny if boot ends without the owner's host (plugins 5a, D-bootq-per-viewer).
    const check = () => {
      if (!hasHost('script', owner)) cancelWhere(r => r.id === entry.request.id);
    };
    void boot.settled.then(check, check);
  }
  if (details.kind === 'project' && details.opening) {
    const opening = details.opening;
    const cancel = () => {
      opening.releases.delete(cancel);
      cancelWhere(request => request.id === entry.request.id);
    };
    opening.releases.add(cancel);
    void promise.then(() => opening.releases.delete(cancel));
  }
  const result = waitForConsent(entry, signal);
  emit();
  return result;
}
/** Cancellation belongs to a consumer; the UI entry always settles one shared promise. */
function waitForConsent(entry: Entry, signal?: AbortSignal): Promise<LiveAttachAnswer> {
  if (!signal) { entry.waiters = undefined; return entry.promise; }
  const token = {};
  entry.waiters?.add(token);
  return import('./rv-code-consent-waiter').then(m => m.waitForCodeConsent(entry.promise, signal, () => {
    entry.waiters?.delete(token);
    const index = queue.indexOf(entry);
    if (index >= 0 && entry.waiters?.size === 0) {
      queue.splice(index, 1); entry.resolve(false); emit();
    }
  }));
}
/** The id guards a stale click/closing transition from answering the next origin. */
export function answerCodeConsent(id: number, granted: LiveAttachAnswer, always = false, viewer?: object | null): void {
  const canAnswer = (owner?: object) => !owner || (owner === viewer && hasHost('script', owner));
  const entry = queue[0];
  if (!entry || entry.request.id !== id || !canAnswer(entry.owner)) return;
  if (granted === 'stop' && entry.request.kind !== 'live-attach') return;
  queue.shift();
  const request = entry.request;
  const rememberOrigin = granted === true && always && request.kind === 'script' && !request.connected && request.origin !== null;
  if (request.kind === 'project' && unknownProject(request.key)) {
    if (request.opening && !request.opening.closed) {
      const decisions = openingDecisions.get(request.opening) ?? new Map<string, boolean>();
      decisions.set(request.key, granted === true);
      openingDecisions.set(request.opening, decisions);
    }
  } else if (request.kind === 'project' || rememberOrigin) {
    setCodeConsent(request.key, granted === true);
  }
  entry.resolve(granted);
  // An Always grant can satisfy already queued requests for this same key,
  // never a different origin or the other code-consent namespace.
  if (rememberOrigin) {
    for (let i = queue.length - 1; i >= 0; i--) {
      const { request: queued, owner } = queue[i];
      if (!canAnswer(owner)) continue;
      if (queued.kind === 'script' && !queued.connected && queued.key === request.key) queue.splice(i, 1)[0].resolve(true);
    }
  }
  emit();
}
export function usePendingCodeConsent(viewer?: object | null): PendingCodeConsent | null {
  const read = () => pendingCodeConsent(viewer);
  return useSyncExternalStore(subscribeCodeConsent, read, read);
}

export function scriptOriginConsentKey(origin: string | null): string {
  return `script-origin:${consentOrigin(origin) ?? 'unknown'}`;
}
export function requestScriptCodeConsent(origin: string | null, count: number, scope: object, connected = false, documentKey?: string, signal?: AbortSignal, boot?: ScriptBoot): Promise<boolean> {
  origin = consentOrigin(origin);
  return requestCodeConsent({ kind: 'script', key: documentKey ?? scriptOriginConsentKey(origin), origin, count, scope, connected }, signal, boot);
}
export function scriptConsentOrigins(): Array<{ origin: string; at: number }> {
  return Object.entries(table()).flatMap(([key, record]) =>
    key.startsWith('script-origin:http') && record?.v === 1 && record.decision === 'granted'
      ? [{ origin: key.slice('script-origin:'.length), at: record.at }] : [])
    .sort((a, b) => a.origin.localeCompare(b.origin));
}
export function _resetCodeConsentForTests(): void {
  cancelWhere(() => true);
  hosts.clear();
  openingDecisions = new WeakMap();
  session = {};
  cleared = false;
  removeLocalStorage(STORAGE_KEY);
  listeners.clear();
}
