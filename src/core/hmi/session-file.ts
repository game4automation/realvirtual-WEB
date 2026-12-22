// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * session-file — the three verbs of a session-only page: Load GLB, Save GLB, Reset (plan-2852 P1b B, D27).
 *
 * There is exactly one document on screen. Load replaces it with the bytes of a file, Save hands the authored
 * state out as a download, Reset returns to the document the page started with. Nothing here writes a project
 * or the browser (documents-projects 7): a loaded file is a TRANSIENT document of the current app session,
 * it carries no manifest row and therefore no `scriptRef` and no live rights (plugins 4/5/5a).
 *
 * - **Load and Reset share one order.** Both reserve their place at the click (`prepareOpen`), ask, and only
 *   then commit; a newer click makes an older one a silent no-op — the last click wins (plan-2718).
 * - **Reset is a fresh load** of the start document through the normal source resolver (`openDocument`), which
 *   on a session-only page runs like `?fresh=1` — no draft, no recovery (plan-2677, documents-projects 9).
 * - **A failure is a finding, not a toast** (ui-surfaces N1): one stable id, replaced by the next attempt and
 *   cleared when the source changes.
 * - **Save exports the authored state**, never the runtime tree (bake-picking 13). References stay qualified
 *   references: the online library is never embedded (documents-projects 4, node-identity 6/9/12/14).
 *
 * Lazy: reached only through `session-command-impl.ts` (tier-boundary 5/6).
 */

import { CommandError } from './rv-command-registry';
import { glbKindOfJson } from './session-glb-kind';
import { showInstruction } from './instruction-store';
import { askConfirm } from './delete-confirm-store';
import { clearProblemsOfCode, reportProblem } from './problems-store';
import { needsTermsForAction, requireTermsForAction, TERMS_REFUSAL } from './usage-gate';
import { getSceneStore } from './scene/scene-store-ref';
import { makeDraftScene } from './scene/rv-scene-types';
import { resolveActiveDocumentView } from '../editor/active-document-view';
import { getActiveAssetContext } from '../editor/active-asset-store';
import { downloadAssetGlb, GlbDownloadError, sanitizeAssetFileName } from '../editor/rv-asset-library-save';
import { latestPreparedOpenId, prepareOpen, type DocumentOpenContext } from '../engine/rv-document-open';
import { parseGlbChunks } from '../persistence/rv-glb-chunks';
import { getProjectStore } from '../project/project-store';
import { requireSharedModelExportAllowed } from '../share/rv-share-store';
import { getSessionOrigin, markSessionClean, type SessionOrigin } from '../rv-session-policy';
import type { RVViewer } from '../rv-viewer';

/** The one stable id of the finding a failed load or reset leaves (ui-surfaces N1). */
export const SESSION_LOAD_PROBLEM_ID = 'session-load-failed';
export const SESSION_LOAD_PROBLEM_CODE = 'session-load-failed';

export const SESSION_LOAD_QUESTION = {
  title: 'Replace the current model?',
  message: 'The model on screen is replaced by the file. Changes you have not saved with Save GLB are lost.',
  confirmLabel: 'Replace model',
} as const;
export const SESSION_RESET_QUESTION = {
  title: 'Reset to the start model?',
  message: 'Your changes are discarded and the model you started with is loaded again. This cannot be undone.',
  confirmLabel: 'Reset',
} as const;

/** What a load or reset ended in. `cancelled`: the user said no; `superseded`: a newer click took over. */
export type SessionOpenOutcome = { status: 'done'; name: string } | { status: 'cancelled' } | { status: 'superseded' };

/** The kind of GLB a file is: written by realvirtual (carries the document id stamp) or a plain one. */
export type SessionGlbKind = 'realvirtual' | 'plain';

/**
 * Who opens a validated GLB as the session's document. The core default opens it as a transient scene over the
 * bytes; the transient editor entry (plan-2852 P1b C) registers a host that opens it in the asset editor, and a
 * plain GLB there becomes an empty scene plus a CAD part.
 */
export interface SessionDocumentHost {
  openGlb(input: { bytes: Uint8Array; name: string; kind: SessionGlbKind; url: string; context: DocumentOpenContext }): Promise<void>;
  /**
   * Optional: take the start document back into the host's own surface (the transient editor). Resolves `true`
   * when the host did it, `false` when it is not the surface on screen — Reset then reloads the start document
   * through the normal source resolver.
   */
  resetToOrigin?(input: { origin: SessionOrigin; context: DocumentOpenContext }): Promise<boolean>;
}

let host: SessionDocumentHost | null = null;
/** Register the document host of the session; the returned release restores the core default. */
export function registerSessionDocumentHost(next: SessionDocumentHost): () => void {
  host = next;
  return () => { if (host === next) host = null; };
}

const defaultHost: SessionDocumentHost = {
  async openGlb({ name, url, context }) {
    const store = getSceneStore();
    if (!store) throw new Error('The workspace is not ready yet — try again in a moment.');
    await store.openTransient(makeDraftScene({ kind: 'builtin', url, label: name }, name), { intent: 'explicit', openContext: context });
  },
};

// ─── Validation ───────────────────────────────────────────────────────────────────────────

/** A file the browser hands over: a `File`, or any `Blob` with an optional name. */
export type SessionFile = Blob & { readonly name?: string };

export function isSessionFile(value: unknown): value is SessionFile {
  return typeof Blob !== 'undefined' && value instanceof Blob;
}

const stripGlb = (name: string): string => name.replace(/\.glb$/i, '').trim() || 'Model';

/**
 * Read and classify the bytes. Throws a sentence the user can act on for anything that is not a GLB (wrong
 * file) or not a readable one (damaged). A GLB written by realvirtual carries `idVersion` / a node id in its
 * scene extras; every other GLB is a plain one.
 */
export async function readSessionGlb(file: SessionFile): Promise<{ bytes: Uint8Array; name: string; kind: SessionGlbKind }> {
  const label = file.name ? `"${file.name}"` : 'The file';
  const bytes = new Uint8Array(await file.arrayBuffer());
  const magic = bytes.byteLength >= 4 ? String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) : '';
  if (magic !== 'glTF') throw new Error(`${label} is not a GLB file. Only binary glTF (.glb) can be loaded.`);
  let json: Record<string, unknown>;
  try { json = parseGlbChunks(bytes).json; }
  catch (error) { throw new Error(`${label} is damaged and cannot be read (${error instanceof Error ? error.message : String(error)}).`); }
  return { bytes, name: stripGlb(file.name ?? 'Model'), kind: glbKindOfJson(json) };
}

// ─── Findings (N1) ────────────────────────────────────────────────────────────────────────

function reportSessionFailure(action: 'Load' | 'Reset', name: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  reportProblem({
    id: SESSION_LOAD_PROBLEM_ID, severity: 'error', code: SESSION_LOAD_PROBLEM_CODE,
    title: action === 'Load' ? `"${name}" could not be loaded` : 'The start model could not be loaded again',
    detail: `${detail} The model on screen is unchanged.`,
  });
}

/** The source changed (a successful load or reset): the old finding is no longer true. */
export function clearSessionFindings(): void {
  clearProblemsOfCode(SESSION_LOAD_PROBLEM_CODE);
}

// ─── Blob URLs of loaded files ────────────────────────────────────────────────────────────

let liveUrl: string | null = null;
function keepOnly(url: string | null): void {
  if (liveUrl && liveUrl !== url) { try { URL.revokeObjectURL(liveUrl); } catch { /* best effort */ } }
  liveUrl = url;
}

/**
 * The last click wins (plan-2718): a request is superseded once another open owns the screen, or once a newer
 * click has reserved its place — even before that one has asked its question.
 */
function isSuperseded(request: ReturnType<typeof prepareOpen>): boolean {
  return !request.current() || latestPreparedOpenId() > request.openId;
}

/** Deliver the context a session open runs under: its failure is reported here (N1), not by the generic toast. */
const sessionContext = (context: DocumentOpenContext): DocumentOpenContext => ({ ...context, failureReport: 'deferred' });

// ─── Load ────────────────────────────────────────────────────────────────────────────────

/** The hint on the existing notice surface; the thrown reason carries the same sentence to MCP and tests. */
export const PLAIN_GLB_REFUSAL = 'Use Add CAD to add this file as a part.';

function refusePlainGlb(name: string): never {
  showInstruction({
    id: 'session-load-add-cad', text: 'Use Add CAD to add this file as a part.', source: 'session-load',
    anchor: { kind: 'edge', edge: 'bottom' }, style: 'toast', autoClearAfterMs: 8_000,
  });
  throw new CommandError(`"${name}" is not a realvirtual document. ${PLAIN_GLB_REFUSAL}`, undefined, 'refused');
}

/**
 * Load a GLB file as the session's document. `ask: false` skips the question (the caller already asked).
 * Throws when the file is refused or the open fails — after restoring the previous state; the finding is
 * already reported then.
 */
export async function loadSessionGlb(file: SessionFile, opts: { ask?: boolean } = {}): Promise<SessionOpenOutcome> {
  const request = prepareOpen('document', 'Load GLB'); // the click order is reserved before any await
  const displayName = stripGlb(file.name ?? 'Model');
  let url: string | null = null;
  let refusedAsPart = false;
  try {
    const glb = await readSessionGlb(file); // a wrong or damaged file is refused before the question
    // A GLB without the realvirtual document stamp is a part, not a document (D31). Until the transient editor
    // entry (Paket C) registers a host that can open it, it is refused: nothing is replaced, no finding is raised.
    if (glb.kind === 'plain' && !host) { refusedAsPart = true; refusePlainGlb(displayName); }
    if (opts.ask !== false && !await askConfirm(SESSION_LOAD_QUESTION)) return { status: 'cancelled' };
    if (isSuperseded(request)) return { status: 'superseded' };
    url = URL.createObjectURL(new Blob([glb.bytes as BlobPart], { type: 'model/gltf-binary' }));
    const context = sessionContext(request.commit());
    await (host ?? defaultHost).openGlb({ bytes: glb.bytes, name: glb.name, kind: glb.kind, url, context });
    keepOnly(url);
    clearSessionFindings();
    markSessionClean(); // the loaded state is the new clean point
    return { status: 'done', name: glb.name };
  } catch (error) {
    if (url && url !== liveUrl) { try { URL.revokeObjectURL(url); } catch { /* best effort */ } }
    if (refusedAsPart) throw error; // a refusal, not a failure: no finding
    if (isSuperseded(request)) return { status: 'superseded' }; // a newer click owns the screen now
    reportSessionFailure('Load', displayName, error);
    throw error;
  }
}

// ─── Reset ───────────────────────────────────────────────────────────────────────────────

/** True when a start document is known, i.e. the page is session-only and its first document opened. */
export function hasSessionOrigin(): boolean {
  return getSessionOrigin() !== null;
}

/** Reload the start document. `ask: false` skips the question (MCP with `confirm: true`). */
export async function resetSession(opts: { ask?: boolean } = {}): Promise<SessionOpenOutcome> {
  const origin = getSessionOrigin();
  if (!origin) throw new CommandError('Reset needs a session-only application with a start model.', undefined, 'unavailable');
  const request = prepareOpen('document', 'Reset');
  try {
    if (opts.ask !== false && !await askConfirm(SESSION_RESET_QUESTION)) return { status: 'cancelled' };
    if (isSuperseded(request)) return { status: 'superseded' };
    const store = getSceneStore();
    if (!store) throw new Error('The workspace is not ready yet — try again in a moment.');
    // The start project and backend are the ones captured at entry; another one is current → never a silent switch.
    if (getProjectStore().getBackend() !== origin.backend) throw new Error('The project the page started with is no longer open.');
    const context = sessionContext(request.commit());
    const handled = await host?.resetToOrigin?.({ origin, context }) === true;
    if (!handled) await store.openDocument(origin.documentId, { name: origin.name, intent: 'explicit', openContext: context, updateUrl: false });
    keepOnly(null);
    clearSessionFindings();
    markSessionClean();
    return { status: 'done', name: origin.name };
  } catch (error) {
    if (isSuperseded(request)) return { status: 'superseded' };
    reportSessionFailure('Reset', origin.name, error);
    throw error;
  }
}

// ─── Save ────────────────────────────────────────────────────────────────────────────────

export interface SessionSaveResult { fileName: string; bytes: number; downloaded: boolean }

/** Why a save is refused right now, or null. Read by `enabled()` so the tooltip and the tool answer match. */
export function sessionSaveRefusal(): string | null {
  const active = getActiveAssetContext();
  if (active?.doc.lockOwner?.kind === 'test-run') return 'A test run is active. Stop it first: the file holds the authored state, not the running one.';
  return null;
}

function handOver(bytes: ArrayBuffer | Uint8Array, fileName: string): void {
  const blob = new Blob([bytes as BlobPart], { type: 'model/gltf-binary' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Export the authored state as a GLB. `download: true` (a click) hands the file to the browser and — only after
 * that worked — marks the state clean; `false` (MCP) answers name and size and leaves everything as it was.
 * A failed export or hand-over leaves the unload warning where it was (and raises it).
 */
export async function saveSessionGlb(viewer: RVViewer, opts: { download: boolean }): Promise<SessionSaveResult> {
  const refusal = sessionSaveRefusal();
  if (refusal) throw new CommandError(refusal, undefined, 'refused');
  requireSharedModelExportAllowed();
  const view = resolveActiveDocumentView(null);
  const fileName = `${sanitizeAssetFileName(view?.name ?? 'model')}.glb`;
  let size = 0;
  let delivered = false;
  const deliver = (glb: ArrayBuffer | Uint8Array): void => {
    size = glb.byteLength;
    if (!opts.download) return;
    handOver(glb, fileName);
    delivered = true;
  };
  try {
    const active = getActiveAssetContext();
    if (active && active.viewer === viewer && !active.doc.isDisposed) {
      // The editor's own authored export: terms, online-library rule, queue, document-change check (bake-picking 13).
      if (!await downloadAssetGlb(viewer, active.doc, view?.name ?? 'model', deliver)) {
        throw new CommandError('The model could not be exported right now.', undefined, 'refused');
      }
    } else {
      const store = getSceneStore();
      if (!store) throw new CommandError('There is no model to save.', undefined, 'unavailable');
      if (needsTermsForAction() && !await requireTermsForAction('Export model')) throw new CommandError(TERMS_REFUSAL, undefined, 'refused');
      const before = JSON.stringify(store.documentIdentity());
      const glb = await store.exportSceneGlb({ embedReferences: false }); // references stay references
      if (JSON.stringify(store.documentIdentity()) !== before) throw new Error('The document changed while the file was prepared. Save again.');
      deliver(glb);
    }
  } catch (error) {
    // A failed export or hand-over never reaches `markSessionClean`: whatever warned before still warns.
    throw error instanceof GlbDownloadError ? new CommandError(`GLB download failed: ${error.message}`, undefined, 'refused') : error;
  }
  if (delivered) markSessionClean();
  return { fileName, bytes: size, downloaded: delivered };
}
