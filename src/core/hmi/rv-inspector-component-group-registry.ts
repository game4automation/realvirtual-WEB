// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export interface InspectorComponentGroup {
  /** Plugin/feature id, or the core registration's own id. */
  owner: string;
  id: string;
  anchor: string;
  label: string;
  order?: number;
}
export interface InspectorComponentGroupMember {
  /** Plugin/feature id, or the core registration's own id. */
  owner: string;
  groupId: string;
  componentType: string;
  label: string;
  order?: number;
  /** Optional presentation gate; never loads a feature body. */
  enabled?: () => boolean;
}
interface Registration<T> { spec: T; sequence: number }
const groups = new Map<string, Registration<InspectorComponentGroup>>();
const members = new Map<string, Registration<InspectorComponentGroupMember>>();
// Like UIPluginRegistry's sequence, remembered across owner release/re-registration.
// Only identities remain here, never a released entry or its enabled predicate.
const sequences = new Map<string, number>();
let nextSequence = 0;
function sequence(kind: string, key: string, owner: string): number {
  const identity = JSON.stringify([kind, key, owner]);
  let value = sequences.get(identity);
  if (value === undefined) { value = nextSequence++; sequences.set(identity, value); }
  return value;
}
function ordered<T extends { order?: number }>(entries: Registration<T>[]): T[] {
  // contract-ui-surfaces 3: declared order, registration ties, own place after off/on.
  return entries.sort((a, b) => (a.spec.order ?? 100) - (b.spec.order ?? 100)
    || a.sequence - b.sequence).map(entry => entry.spec);
}
const listeners = new Set<() => void>();
let revision = 0;
function changed(): void { revision++; for (const listener of listeners) listener(); }
export const inspectorComponentGroupsVersion = (): number => revision;
export function subscribeInspectorComponentGroups(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function registerInspectorComponentGroup(spec: InspectorComponentGroup): () => void {
  const entry = { spec: { ...spec }, sequence: sequence('group', spec.id, spec.owner) };
  groups.set(spec.id, entry); changed();
  return () => { if (groups.get(spec.id) === entry) { groups.delete(spec.id); changed(); } };
}
export function registerInspectorComponentGroupMember(spec: InspectorComponentGroupMember): () => void {
  const key = `${spec.groupId}:${spec.componentType}`;
  const entry = { spec: { ...spec }, sequence: sequence('member', key, spec.owner) };
  members.set(key, entry); changed();
  return () => { if (members.get(key) === entry) { members.delete(key); changed(); } };
}
export function inspectorComponentGroups(): InspectorComponentGroup[] {
  return ordered([...groups.values()]);
}
export function inspectorComponentGroupMembers(groupId: string): InspectorComponentGroupMember[] {
  return ordered([...members.values()].filter(({ spec }) => spec.groupId === groupId && (spec.enabled?.() ?? true)));
}
/** Host teardown by plugin id; activation hooks re-register, retaining their original order. */
export function unregisterInspectorComponentGroups(owner: string): void {
  let removed = false;
  for (const [key, entry] of groups) {
    if (entry.spec.owner === owner) { groups.delete(key); removed = true; }
  }
  for (const [key, entry] of members) {
    if (entry.spec.owner === owner) { members.delete(key); removed = true; }
  }
  if (removed) changed();
}
