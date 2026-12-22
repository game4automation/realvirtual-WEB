// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * import-job-store.ts — the ONE running import job behind the Unified Import
 * Dialog and the floating outcome tile.
 *
 * The job runs here — a module-level singleton that survives dialog
 * unmounts — never inside a component. The dialog (which stays open as a
 * blocking modal while the job runs) and the outcome tile are two VIEWS of
 * this store, subscribed via `useSyncExternalStore`.
 *
 * Deliberately one serial batch at a time: a second import can
 * start once the first finished or was cancelled. Simple, predictable, and it
 * respects the WASM heap that a parallel STEP tessellation would exhaust.
 */

import { useSyncExternalStore } from 'react';
import { writeLocalStorage } from '../../core/rv-safe-storage';
import type { RVViewer } from '../../core/rv-viewer';
import type { RVViewerPlugin } from '../../core/rv-plugin';
import {
  resolveProviderSafe,
  type CadImportProvider,
  type ImportProgress,
  type ImportProviderInput,
  type ImportResultItem,
} from '../../core/import/rv-import-provider';
import { commandRegistry } from '../../core/hmi/rv-command-registry';
import { importObject } from '../../core/import/rv-import-object';
import type { ByteOrigin } from '../../core/engine/rv-script-trust';

/**
 * plan-2429 import boundary: a file the user chose or dropped is local input. Every
 * other input (catalog entries, a provider's own source) states nothing, which the
 * sinks treat as not local.
 */
const LOCAL_INPUT: ByteOrigin = Object.freeze({ originClass: 'local-input', sourceUrl: null });
import { ensureFeatureIfDeclared } from '../../core/rv-feature-loader';

/** The slice of AssetEditorPlugin the editor sink needs (avoids a hard import). */
type AssetEditorLike = RVViewerPlugin & {
  importItems(items: ImportResultItem[], opts?: { closeMeshes?: boolean; signal?: AbortSignal; byteOrigin?: ByteOrigin }): Promise<string[]>;
};

/** How the last job ended. `null` while idle-with-no-history or running. */
export interface ImportJobOutcome {
  kind: 'success' | 'warning' | 'error' | 'cancelled';
  errors: string[];
  warnings: string[];
  /** Suggested names of the items that WERE imported (success/warning). */
  importedNames: string[];
}

export interface ImportBatchJob {
  viewer: RVViewer;
  provider: CadImportProvider;
  input: ImportProviderInput;
  opts: StartImportOptions;
  useCommand?: boolean;
  formatId?: string;
  /** Serialized option defaults; committed only after this job succeeds. */
  optionsToPersist?: string;
}

export interface ImportJobSnapshot {
  batch?: { index: number; total: number; results: readonly (ImportJobOutcome | null)[] };
  status: 'idle' | 'running';
  /** Provider label of the running/last job, e.g. "STEP". */
  providerLabel: string | null;
  progress: ImportProgress | null;
  outcome: ImportJobOutcome | null;
}

export interface StartImportOptions {
  /** true → asset-editor sink; false → planner scene placement. */
  isEditor: boolean;
  /** Planner sink only: auto-align the placed object to the floor. */
  alignToFloor: boolean;
  /** Planner sink only: place the result as a locked reference underlay
   *  (plan-741, DXF hall floor plans). Default: false. */
  locked?: boolean;
  /** Editor sink only (plan-783): weld open CAD meshes closed. Absent = true. */
  closeMeshes?: boolean;
}

// ─── Store state ─────────────────────────────────────────────────────────

let _status: ImportJobSnapshot['status'] = 'idle';
let _providerLabel: string | null = null;
let _progress: ImportProgress | null = null;
let _outcome: ImportJobOutcome | null = null;
let _abort: AbortController | null = null;
let _batch: ImportJobSnapshot['batch'];

const _listeners = new Set<() => void>();
let _snapshot: ImportJobSnapshot = { status: 'idle', providerLabel: null, progress: null, outcome: null };

function _notify(): void {
  _snapshot = { status: _status, providerLabel: _providerLabel, progress: _progress, outcome: _outcome, ...(_batch ? { batch: _batch } : {}) };
  for (const l of _listeners) {
    try { l(); } catch (e) { console.error('[import-job] listener error:', e); }
  }
}

export function subscribeImportJob(cb: () => void): () => void {
  _listeners.add(cb);
  return () => { _listeners.delete(cb); };
}

export function getImportJobSnapshot(): ImportJobSnapshot {
  return _snapshot;
}

/** React view of the import job (dialog, tile, toolbar button). */
export function useImportJob(): ImportJobSnapshot {
  return useSyncExternalStore(subscribeImportJob, getImportJobSnapshot);
}

// ─── Actions ─────────────────────────────────────────────────────────────

/** Attribute provider messages once, including messages that already name their source. */
function providerMessage({ id, error }: { id: string; error: string }): string {
  const prefix = `${id}: `;
  return error.startsWith(prefix) ? error : prefix + error;
}

/**
 * Abort the running job (the Cancel button in dialog and tile). No-op when idle.
 *
 * The store goes to `cancelled` HERE, not when the provider's promise finally
 * settles (plan-444 F2). Signalling alone left the UI in its busy state for as
 * long as the abort took to reach whatever was awaiting — an in-flight upload,
 * a poll interval, or an occt tessellation that cannot be interrupted at all —
 * so a click on Cancel looked like nothing had happened. The job is over the
 * moment the user says it is; what is still unwinding in the background is
 * bookkeeping, and {@link _finish} ignores it because the controller it belongs
 * to is no longer the current one.
 */
export function abortImportJob(): void {
  const controller = _abort;
  if (!controller) return;
  controller.abort();
  if (_batch) _batch = { ..._batch, results: _batch.results.map(r => r ?? { kind: 'cancelled', errors: [], warnings: [], importedNames: [] }) };
  _finish({ kind: 'cancelled', errors: [], warnings: [], importedNames: [] });
}

/** Clear the last outcome (tile dismissed / dialog consumed the result). */
export function dismissImportOutcome(): void {
  if (_outcome === null) return;
  _outcome = null;
  _notify();
}

/**
 * Start the one import job. Returns false (and does nothing) while another
 * job is still running — the UI keeps the Import button disabled, this guard
 * is the backstop.
 *
 * The whole run — resolve, then sink — happens here so it survives the
 * dialog collapsing into the progress tile.
 */
export function startImportJob(
  viewer: RVViewer,
  provider: CadImportProvider,
  input: ImportProviderInput,
  opts: StartImportOptions,
): boolean {
  return startImportBatch([{ viewer, provider, input, opts }]);
}

/** Serial execution keeps converter heaps bounded. Results survive cancellation. */
export function startImportBatch(jobs: readonly ImportBatchJob[]): boolean {
  if (_status === 'running' || jobs.length === 0) return false;
  const controller = new AbortController();
  _abort = controller;
  _status = 'running';
  _providerLabel = jobs[0].provider.label;
  _batch = { index: 1, total: jobs.length, results: jobs.map(() => null) };
  _progress = null;
  _outcome = null;
  _notify();

  void (async () => {
    const results: ImportJobOutcome[] = [];
    for (const [index, job] of jobs.entries()) {
      if (_abort !== controller || controller.signal.aborted) return;
      const { viewer, provider, input, opts } = job;
      _providerLabel = provider.label;
      _progress = null;
      _batch = { index: index + 1, total: jobs.length, results: jobs.map((_, i) => results[i] ?? null) };
      _notify();
      const finishJob = (outcome: ImportJobOutcome) => {
        if (_abort !== controller) return;
        if ((outcome.kind === 'success' || outcome.kind === 'warning') && job.formatId && job.optionsToPersist !== undefined) {
          writeLocalStorage(`rv.import.options.${job.formatId}`, job.optionsToPersist);
        }
        results.push(outcome);
        _batch = { ..._batch!, results: jobs.map((_, i) => results[i] ?? null) };
        _notify();
      };
      let errors: string[] = [];
      const warnings: string[] = [];
      const importedNames: string[] = [];
      try {
        if (job.useCommand && provider.command) {
          const command = provider.command(input);
          const result = await commandRegistry.execute(command.id, command.args, { origin: 'ui', viewer, signal: controller.signal, isCurrent: () => _abort === controller });
          if (_abort !== controller) return;
          finishJob({ kind: result.ok ? 'success' : 'error', errors: result.ok ? [] : [result.reason], warnings: [], importedNames: [] });
          continue;
        }
        const result = await resolveProviderSafe(
          provider, input,
          // A progress report from a job the user already cancelled must not
          // repaint the bar the cancel just took down.
          (p) => { if (_abort === controller) { _progress = p; _notify(); } },
          controller.signal,
        );
        if (controller.signal.aborted) {
          // `abortImportJob` already published the cancelled outcome; this is the
          // path for an abort that came from somewhere else (reset for tests).
          _finish({ kind: 'cancelled', errors: [], warnings: [], importedNames: [] }, controller);
          return;
        }
        errors = result.failed.map(providerMessage);
        warnings.push(...(result.warnings ?? []).map(providerMessage));
        const fromUser = input.kind === 'file' || input.kind === 'files' || (input.kind === 'custom' && Array.isArray((input.data as { files?: unknown } | null)?.files));

        if (result.ok.length > 0) {
          // Handing the bytes to the sink is itself measurable work (cache write +
          // GLB parse), so keep the bar alive instead of letting it sit at 100 %.
          _progress = { percent: null, label: opts.isEditor ? 'Adding to asset' : 'Placing in scene' };
          _notify();
          for (const item of result.ok) {
            if (item.kind === 'glb') importedNames.push(item.suggestedName);
          }
          if (opts.isEditor) {
            // Editor mode edits ONE asset and has no scene — always an addition.
            // plan-652: the Editor may be an on-demand feature - activate it first.
            await ensureFeatureIfDeclared(viewer, 'asset-editor', 'command:import');
            const assetEditor = viewer.getPlugin<AssetEditorLike>('asset-editor');
            if (!assetEditor) throw new Error('[import] Editor mode requires the asset-editor plugin.');
            controller.signal.throwIfAborted();
            await assetEditor.importItems(result.ok, { signal: controller.signal, closeMeshes: opts.closeMeshes !== false, ...(fromUser ? { byteOrigin: LOCAL_INPUT } : {}) });
          } else {
            const outcome = await importObject(viewer, result.ok, {
              signal: controller.signal,
              skipAutoAlign: !opts.alignToFloor,
              locked: opts.locked ?? false,
              ...(fromUser ? { byteOrigin: LOCAL_INPUT } : {}),
            });
            warnings.push(...outcome.warnings);
          }
        } else if (errors.length === 0) {
          errors.push('Nothing to import — the source resolved to no items.');
        }

        finishJob({
          kind: errors.length > 0 ? 'error' : warnings.length > 0 ? 'warning' : 'success',
          errors, warnings, importedNames,
        });
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
        finishJob({ kind: 'error', errors, warnings, importedNames });
      }
    }
    if (_abort !== controller) return;
    _finish({
      kind: results.some(r => r.kind === 'error') ? 'error' : results.some(r => r.kind === 'warning') ? 'warning' : 'success',
      errors: results.flatMap(r => r.errors), warnings: results.flatMap(r => r.warnings),
      importedNames: results.flatMap(r => r.importedNames),
    }, controller);
  })();

  return true;
}

/**
 * Publish the end of a job.
 *
 * `owner` is the controller the outcome belongs to. A job that was cancelled —
 * or superseded by a later start — is no longer the current one, and its late
 * outcome is DROPPED rather than allowed to overwrite what the user already
 * sees. Without that, a Cancel during a slow conversion would flash "cancelled"
 * and then be replaced by the stale result seconds later.
 */
function _finish(outcome: ImportJobOutcome, owner?: AbortController): void {
  if (owner && _abort !== owner) return;
  _abort = null;
  _status = 'idle';
  _progress = null;
  _outcome = outcome;
  _notify();
}

/** Test-only: hard reset between test cases. */
export function _resetImportJobForTests(): void {
  _abort?.abort();
  _abort = null;
  _status = 'idle';
  _batch = undefined;
  _providerLabel = null;
  _progress = null;
  _outcome = null;
  _notify();
}
