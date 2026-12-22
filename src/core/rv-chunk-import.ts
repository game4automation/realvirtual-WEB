// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Cache-bust retries offered before the Problems entry switches to Reload. */
export const FEATURE_MAX_RETRIES = 2;
/** Query parameter that makes a retried chunk URL a new module-map key. */
export const FEATURE_RETRY_QUERY = 'rv-retry';

export interface ChunkImportState {
  /** URL of the chunk whose import failed — a retry re-imports it with a cache-bust query. */
  failedUrl: string | null;
  /** Retry counter (the cache-bust value). */
  retries: number;
  /** Failed imports of the body so far. */
  importFailures: number;
}

/**
 * The module URL a failed dynamic import names (Chromium: "Failed to fetch dynamically
 * imported module: <url>", Firefox: "error loading dynamically imported module: <url>").
 * Null when the engine does not say (Safari) — then only a reload helps.
 */
export function failedChunkUrl(error: unknown): string | null {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  const m = /dynamically imported module:?\s+(\S+)/i.exec(msg);
  return m ? m[1] : null;
}

/** `url` with `rv-retry=<n>` appended — a fresh module-map key for the same file. */
export function withRetryQuery(url: string, n: number): string {
  const hash = url.indexOf('#');
  const base = hash >= 0 ? url.slice(0, hash) : url;
  const sep = base.includes('?') ? (/[?&]$/.test(base) ? '' : '&') : '?';
  return `${base}${sep}${FEATURE_RETRY_QUERY}=${n}`;
}

/** Native dynamic import of a computed URL (kept out of bundler analysis). */
const importUrl = <T>(url: string): Promise<T> =>
  import(/* @vite-ignore */ url) as Promise<T>;

/**
 * Imports the body. The browser keeps a failed `import()` in its module map for the
 * page's lifetime, so re-running `def.load` after a failure fails again without a
 * request. After a failure the URL from the error is re-imported with a cache-bust
 * query: a new module-map key, the same file (dev server and production build alike;
 * the body's own static imports keep their URLs and stay shared).
 */
export async function importChunk<T>(state: ChunkImportState, load: () => Promise<T>): Promise<T> {
  try {
    if (state.failedUrl) {
      state.retries++;
      return await importUrl<T>(withRetryQuery(state.failedUrl, state.retries));
    }
    return await load();
  } catch (error) {
    state.importFailures++;
    if (!state.failedUrl) state.failedUrl = failedChunkUrl(error);
    throw error;
  }
}

/** A failed static dependency retains its URL: bounded retries fall back to Reload. */
export function canRetryChunk(state: ChunkImportState): boolean {
  return state.importFailures <= FEATURE_MAX_RETRIES;
}
