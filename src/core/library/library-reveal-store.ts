// SPDX-License-Identifier: AGPL-3.0-only
export interface LibraryRevealRequest { token: number; projectId: string; documentId?: string; collection?: string }
let token = 0;
let snap: LibraryRevealRequest | null = null;
const subs = new Set<() => void>();
export const subscribeLibraryReveal = (l: () => void) => { subs.add(l); return () => { subs.delete(l); }; };
export const getLibraryRevealSnapshot = () => snap;
export function requestLibraryReveal(r: Omit<LibraryRevealRequest, 'token'>): LibraryRevealRequest {
  snap = { ...r, token: ++token };
  subs.forEach(l => l());
  return snap;
}
