// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Private-feature seam for handling the AI activity-bar entry. */

import { useSyncExternalStore } from 'react';

export type AiEntryAction = 'open' | 'toggle';
export type AiEntryHandler = (action?: AiEntryAction) => Promise<boolean>;

let handler: AiEntryHandler | null = null;
let open = false;
const openListeners = new Set<() => void>();
const handlerListeners = new Set<() => void>();

/** Install or remove the handler owned by the private AI prompt plugin. */
export function setAiEntryHandler(fn: AiEntryHandler | null): void {
  if (handler === fn) return;
  handler = fn;
  for (const listener of handlerListeners) listener();
}

/** Read the current handler without coupling the open core to the private panel. */
export function getAiEntryHandler(): AiEntryHandler | null {
  return handler;
}

export function subscribeAiEntryHandler(listener: () => void): () => void {
  handlerListeners.add(listener);
  return () => { handlerListeners.delete(listener); };
}

/**
 * Reactively reports whether an AI window exists behind the entry (plan-2578
 * W7): with the private handler installed, the entry toggles that window and
 * is a window toggle; without it, the entry only opens Settings ▸ AI and is not.
 */
export function useAiEntryHasWindow(): boolean {
  return useSyncExternalStore(subscribeAiEntryHandler, () => handler !== null, () => false);
}

/** Mirror the private prompt panel's open state into the public activity bar. */
export function setAiEntryOpen(next: boolean): void {
  if (open === next) return;
  open = next;
  for (const listener of openListeners) listener();
}

export function getAiEntryOpen(): boolean {
  return open;
}

export function subscribeAiEntryOpen(listener: () => void): () => void {
  openListeners.add(listener);
  return () => { openListeners.delete(listener); };
}

/** Reactively reports whether the private AI prompt window is open. */
export function useAiEntryOpen(): boolean {
  return useSyncExternalStore(subscribeAiEntryOpen, getAiEntryOpen, () => false);
}

let busy = false;
const busyListeners = new Set<() => void>();

/** Mirror "an AI run is in progress" into the public activity bar (works while the panel is closed). */
export function setAiEntryBusy(next: boolean): void {
  if (busy === next) return;
  busy = next;
  for (const listener of busyListeners) listener();
}

export function getAiEntryBusy(): boolean {
  return busy;
}

export function subscribeAiEntryBusy(listener: () => void): () => void {
  busyListeners.add(listener);
  return () => { busyListeners.delete(listener); };
}

/** Reactively reports whether the private AI prompt run is in progress. */
export function useAiEntryBusy(): boolean {
  return useSyncExternalStore(subscribeAiEntryBusy, getAiEntryBusy, () => false);
}
