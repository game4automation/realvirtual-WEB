// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Page navigation, not a model command (commands-mcp rules 1/2).
 * Normal reload invokes the existing project, variant and CONNECT beforeunload guards.
 * Keep those guards authoritative, including when the HMI has crashed.
 */
export function reloadViewer(): void {
  window.location.reload();
}

/** Same document-language / browser-language precedence as uiLanguage(). */
export function reloadLabel(): string {
  const language = document.documentElement.lang || navigator.language || 'en';
  return language.toLowerCase().split('-')[0] === 'de' ? 'Neu laden' : 'Reload';
}

export const LOAD_STALL_TIMEOUT_MS = 30_000;

/** One timer per load; repeated reports of the same progress do not postpone recovery. */
export function createLoadStallWatch(onStalled: (stalled: boolean) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let previous: string | undefined;
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
    previous = undefined;
    onStalled(false);
  };
  const progress = (key: string) => {
    if (key === previous) return;
    clearTimeout(timer);
    previous = key;
    onStalled(false);
    timer = setTimeout(() => onStalled(true), LOAD_STALL_TIMEOUT_MS);
  };
  return { stop, progress, start: () => { stop(); progress('boot'); } };
}
