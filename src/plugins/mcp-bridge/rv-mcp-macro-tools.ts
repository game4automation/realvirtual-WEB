// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mcp-macro-tools — the `web_macro_*` tools of plan-641 (Phases 1 + 2).
 *
 *  - record_start / record_stop — a recording of MCP command calls (see
 *    rv-mcp-macro.ts for the contract: serial steps, controlled interruption);
 *  - list / get / annotate — read and comment the macros of the OPEN document;
 *  - save — `macros/<name>.macro.json` into a writable project folder (the GLB
 *    copy is written by every document save, `extras.realvirtual.Macros`, M5);
 *  - import — the way back (Phase 2b): a macro from the project folder (name or
 *    project-relative path) or inline JSON (no folder needed: the public demo)
 *    into the book of the OPEN document, so it can be replayed on another copy;
 *  - assert — an assertion line (`kind: 'assert'`, check allowlist gap |
 *    contact, plan-641 Phase 4): measured when it is added and on every replay;
 *  - replay / status / cancel — a replay is a JOB (M2): it answers with a
 *    `jobId` at once, because CONNECT gives up on a call after its timeout while
 *    the browser would keep executing. One job per document; bound to the
 *    document it started on (`document-changed` otherwise); foreign edits in
 *    between are reported as `concurrentEdit`, not refused.
 *
 * Replay runs every line through the same `runCommandStep` as `web_execute`,
 * with a fresh context per step and recording off, under the dialog policy.
 */

import { intakeNativeBytesIfPresent } from '../../core/engine/rv-native-byte-admission';
import { markLoadedNativeMacro } from '../../core/engine/rv-native-loaded-macro';
import type { RVViewer } from '../../core/rv-viewer';
import { McpTool, McpParam } from '../../core/engine/rv-mcp-tools';
import { commandRegistry } from '../../core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered } from '../../core/hmi/editor-command-descriptors';
import { getActiveAssetContext, subscribeActiveAsset } from '../../core/editor/active-asset-store';
import { getSceneStore } from '../../core/hmi/scene/scene-store-ref';
import { dryRunLines, parseAssertArgs, parseAssertExpect, runReplayJob, validMacroFromStep } from './rv-mcp-macro-replay';
export { dryRunLines, parseAssertArgs, parseAssertExpect, runReplayJob, MACRO_STEP_FAILED } from './rv-mcp-macro-replay';
import {
  isReplayableStatus,
  jobSummary,
  macroBookOf,
  macroFilePath,
  macroJobs,
  macroRecorder,
  macroSizeBytes,
  MACRO_SIZE_HINT_BYTES,
  normalizeMacro,
  parseMacroMeta,
  serializeMacro,
  type MacroJob,
  type RvMacro,
  type RvMacroAssertStep,
  type RvMacroBook,
  noteOf,
  RV_MACRO_SCHEMA,
} from './rv-mcp-macro';
import {
  failedExpectation,
  isGeometryCheck,
  runGeometryCheck,
} from './rv-mcp-check-tools';
import {
  documentKeyOf,
  gatewayOutdatedRefusal,
  stepDocumentOf,
  type StepDocument,
  type StopRules,
} from './rv-mcp-command-tools';

function err(message: string, extra?: Record<string, unknown>): string {
  return JSON.stringify({ error: message, ...(extra ?? {}) });
}

export class McpMacroTools {
  constructor(private readonly getViewer: () => RVViewer | undefined) {}

  private get viewer(): RVViewer | undefined { return this.getViewer(); }

  /** The open document and its book, or the reason there is none. */
  private _book(): { doc: StepDocument; book: RvMacroBook; name: string } | string {
    ensureEditorCommandsRegistered();
    const viewer = this.viewer;
    commandRegistry.attachViewer(viewer);
    const doc = stepDocumentOf(commandRegistry.captureContext(viewer));
    if (!doc) return 'No document is open — open one with web_document_open or web_editor_open';
    const book = macroBookOf(doc, () => viewer?.currentModelRoot?.userData?.['realvirtual']);
    const name = getActiveAssetContext()?.doc?.name ?? (doc as { name?: string }).name ?? '';
    return { doc, book, name };
  }

  @McpTool('Start recording a macro of your MCP model changes (resolved args + _reason/_source/_confidence); an existing name continues. Undo, redo or a manual edit ends it. Guide: web_help(macros).', { readOnly: false })
  async webMacroRecordStart(
    @McpParam('name', 'Macro name.') name: string,
  ): Promise<string> {
    const ctx = this._book();
    if (typeof ctx === 'string') return err(ctx);
    const trimmed = String(name ?? '').trim();
    if (!trimmed) return err('name is required');
    const active = getActiveAssetContext()?.doc;
    try {
      const info = macroRecorder.start(ctx.doc, ctx.book, trimmed, {
        ...(active?.id ? { id: active.id } : {}), name: ctx.name,
      }, (interrupt) => {
        const scene = getSceneStore();
        const isScene = scene?.document === ctx.doc;
        const root = this.viewer?.currentModelRoot;
        const changed = () => {
          if (stepDocumentOf(commandRegistry.captureContext(this.viewer)) !== ctx.doc
            || (isScene && this.viewer?.currentModelRoot !== root)) interrupt('document-changed');
        };
        const offAsset = subscribeActiveAsset(changed);
        const offScene = scene?.subscribe(changed);
        return () => { offAsset(); offScene?.(); };
      });
      return JSON.stringify({
        recording: info.name, steps: info.steps, document: ctx.name,
        note: 'Run model changes via web_execute / web_batch / bound web_editor_* tools; stop with web_macro_record_stop.',
      });
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e));
    }
  }

  @McpTool('Stop the recording and return its summary, or why the last one was interrupted. The next document save embeds it in the GLB.', { readOnly: false })
  async webMacroRecordStop(): Promise<string> {
    const r = macroRecorder.stop();
    if (!r) {
      const last = macroRecorder.lastInterruption;
      return last
        ? JSON.stringify({ recording: null, interrupted: { name: last.name, ...last.interruption } })
        : err('No recording is running');
    }
    const size = macroSizeBytes(r.macro);
    return JSON.stringify({
      name: r.macro.name, steps: r.macro.steps.length, newSteps: r.newSteps,
      failedOrNoop: r.macro.steps.filter((s) => s.kind === 'command' && !isReplayableStatus(s.result.status)).length,
      ...(size > MACRO_SIZE_HINT_BYTES ? { warning: `Macro is ${Math.round(size / 1024)} KB (aim < 100 KB)` } : {}),
      saved: 'embedded on the next document save (web_editor_save / web_document_save)',
    });
  }

  @McpTool('List the macros of the open document, the running recording and the jobs; files adds unimported macros/*.macro.json.', { readOnly: true })
  async webMacroList(
    @McpParam('files', 'Default false.', 'boolean', false) files?: boolean,
  ): Promise<string> {
    const ctx = this._book();
    const jobs = macroJobs.list().map((j) => ({ jobId: j.id, kind: j.kind, name: j.name, state: j.state, done: j.done, total: j.total }));
    const fileInfo = files === true
      ? await listMacroFiles(typeof ctx === 'string' ? new Set<string>() : new Set(ctx.book.macros.keys()))
      : null;
    if (typeof ctx === 'string') return JSON.stringify({ macros: [], ...(fileInfo ?? {}), recording: macroRecorder.active, jobs, note: ctx });
    const macros = [...ctx.book.macros.values()].map((m) => ({
      name: m.name,
      steps: m.steps.length,
      replayable: m.steps.filter((s) => s.kind === 'assert' || isReplayableStatus(s.result.status)).length,
      ...(m.interruptions?.length ? { interruptions: m.interruptions.length } : {}),
    }));
    return JSON.stringify({ document: ctx.name, macros, ...(fileInfo ?? {}), recording: macroRecorder.active, jobs });
  }

  @McpTool('Get one macro with every line: command, args, note and recorded result (steps from 1).', { readOnly: true })
  async webMacroGet(
    @McpParam('name', 'Macro name.') name: string,
  ): Promise<string> {
    const ctx = this._book();
    if (typeof ctx === 'string') return err(ctx);
    const m = ctx.book.macros.get(String(name ?? '').trim());
    if (!m) return err(`No macro "${name}" in this document`, { macros: [...ctx.book.macros.keys()] });
    return JSON.stringify({
      ...serializeMacro(m),
      steps: m.steps.map((s, i) => ({ step: i + 1, ...s })),
    });
  }

  @McpTool('Set the reason / source / confidence of one macro line.', { readOnly: false })
  async webMacroAnnotate(
    @McpParam('name', 'Macro name.') name: string,
    @McpParam('step', 'Step (1-based).', 'integer') step: number,
    @McpParam('reason', 'Why.') reason: string,
    @McpParam('source', 'Source of the reason.', 'string', false) source?: string,
    @McpParam('confidence', 'observed | inferred | unverified.', 'string', false) confidence?: string,
  ): Promise<string> {
    const ctx = this._book();
    if (typeof ctx === 'string') return err(ctx);
    const m = ctx.book.macros.get(String(name ?? '').trim());
    if (!m) return err(`No macro "${name}" in this document`);
    const idx = Math.round(Number(step)) - 1;
    const line = m.steps[idx];
    if (!line) return err(`step must be 1..${m.steps.length}`);
    const meta = parseMacroMeta({ _reason: reason, _source: source, _confidence: confidence });
    if (!meta) return err('reason, source or confidence is required');
    line.note = { ...line.note, ...meta };
    ctx.book.touched = true;
    ctx.doc.markMetaDirty?.();
    return JSON.stringify({ name: m.name, step: idx + 1, note: line.note });
  }

  @McpTool('Write a macro to macros/<name>.macro.json in the writable project folder; stripNotes removes reasons and sources.', { readOnly: false })
  async webMacroSave(
    @McpParam('name', 'Macro name.') name: string,
    @McpParam('stripNotes', 'Default false.', 'boolean', false) stripNotes?: boolean,
  ): Promise<string> {
    const ctx = this._book();
    if (typeof ctx === 'string') return err(ctx);
    const m = ctx.book.macros.get(String(name ?? '').trim());
    if (!m) return err(`No macro "${name}" in this document`);
    const payload = serializeMacro(m, { stripNotes: stripNotes === true });
    const relPath = macroFilePath(m.name);
    try {
      const folder = await projectFolder();
      if (!folder || !folder.writable) {
        return JSON.stringify({
          written: null, path: relPath,
          reason: 'No writable project folder is open — the macro stays embedded in the GLB (next document save).',
        });
      }
      const { writeSettingsFile } = await import('../../core/project/rv-project-storage');
      // An explicit export of the macro: a deliberate overwrite of its previous export (plan-2394
      // R2-4). The expectation only matters on a CONNECT folder; a browser folder ignores it.
      await writeSettingsFile(folder.dir, payload, relPath, { kind: 'any' });
      return JSON.stringify({ written: relPath, steps: payload.steps.length, stripNotes: stripNotes === true });
    } catch (e) {
      return err(`Writing ${relPath} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  @McpTool('Import a macro into the open document from the project folder (source: name or path) or inline (json).', { readOnly: false })
  async webMacroImport(
    @McpParam('source', 'Name or project path.', 'string', false) source?: string,
    @McpParam('json', 'Macro JSON.', 'string', false) json?: string,
    @McpParam('overwrite', 'Default false.', 'boolean', false) overwrite?: boolean,
  ): Promise<string> {
    const ctx = this._book();
    if (typeof ctx === 'string') return err(ctx);
    const openId = this.viewer?.documentOpenId, openingRoot = this.viewer?.currentModelRoot;
    const src = typeof source === 'string' ? source.trim() : '';
    const hasJson = json !== undefined && json !== null && !(typeof json === 'string' && json.trim() === '');
    if (!!src === hasJson) return err('Pass exactly one of source (name or path in the project folder) or json (the macro inline)');
    let raw: unknown;
    let from: string;
    if (hasJson) {
      from = 'json';
      if (typeof json === 'string') {
        try { raw = JSON.parse(json); } catch (e) {
          return err(`json is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
        }
      } else {
        raw = json;
      }
    } else {
      const relPath = macroSourcePath(src);
      if (!relPath) return err(`source "${src}" is not a project-relative path (no "..", no absolute path)`);
      from = relPath;
      let folder: Awaited<ReturnType<typeof projectFolder>>;
      try { folder = await projectFolder(); } catch { folder = null; }
      if (!folder) {
        return err('No project folder is open — import the macro inline with json instead', { path: relPath });
      }
      const read = await readProjectJson(folder.dir, relPath);
      if (read.state !== 'ok') {
        return err(read.state === 'missing' ? `${relPath} not found in the project folder` : `${relPath} is not valid JSON`, { path: relPath });
      }
      raw = read.value;
    }
    const macro = normalizeMacro(raw);
    if (!macro) {
      return err(`Not a macro (${from}): it needs a name, steps and $schema "${RV_MACRO_SCHEMA}" (or none)`, { from });
    }
    const existing = ctx.book.macros.has(macro.name);
    if (existing && overwrite !== true) {
      return err(`A macro "${macro.name}" already exists in this document — pass overwrite: true to replace it`, { name: macro.name, from });
    }
    if (macroRecorder.isRecordingFor(ctx.doc) && macroRecorder.active?.name === macro.name) {
      return err(`"${macro.name}" is being recorded — stop the recording first`);
    }
    const warnings: string[] = [];
    if (macro.document.name && ctx.name && macro.document.name !== ctx.name) {
      warnings.push(`Recorded on document "${macro.document.name}", imported into "${ctx.name}" — check the node paths with web_macro_replay dryRun.`);
    }
    const rawSteps = raw && typeof raw === 'object' && Array.isArray((raw as { steps?: unknown }).steps)
      ? (raw as { steps: unknown[] }).steps.length : 0;
    if (rawSteps > macro.steps.length) {
      warnings.push(`${rawSteps - macro.steps.length} of ${rawSteps} lines are unreadable and were skipped.`);
    }
    markLoadedNativeMacro(macro);
    const viewer = this.viewer;
    const current = () => this.viewer === viewer && viewer?.documentOpenId === openId && viewer?.currentModelRoot === openingRoot;
    const pending = intakeNativeBytesIfPresent(openId, {
      macros: [macro], root: viewer?.currentModelRoot,
      resolve: a => typeof a.address === 'string' ? viewer?.registry?.getNodeByAddress(a.address)
        : typeof a.path === 'string' ? viewer?.registry?.getNode(a.path) : null,
    }, false, current);
    if (pending) {
      await pending;
      if (!current()) return err('The importing document changed');
    }
    ctx.book.macros.set(macro.name, macro);
    ctx.book.touched = true;
    ctx.doc.markMetaDirty?.();
    return JSON.stringify({
      name: macro.name, steps: macro.steps.length, warnings, from,
      ...(existing ? { replaced: true } : {}),
    });
  }

  @McpTool('Add an assertion line (check gap|contact) to a macro; measured now and on every replay.', { readOnly: false, timeoutMs: 60_000 })
  async webMacroAssert(
    @McpParam('name', 'Macro name.') name: string,
    @McpParam('check', 'gap | contact.') check: string,
    @McpParam('args', 'JSON {a,b,pose?,toleranceMm?}.') args: string,
    @McpParam('expect', 'JSON {gapMm:{min,max}} | {contact}.') expect: string,
    @McpParam('_reason', 'Why (macro note).', 'string', false) _reason?: string,
    @McpParam('_source', 'Source of the reason.', 'string', false) _source?: string,
    @McpParam('_confidence', 'observed | inferred | unverified.', 'string', false) _confidence?: string,
  ): Promise<string> {
    const ctx = this._book();
    if (typeof ctx === 'string') return err(ctx);
    const trimmed = String(name ?? '').trim();
    if (!trimmed) return err('name is required');
    if (!isGeometryCheck(check)) return err('check must be gap | contact');
    const parsedArgs = parseAssertArgs(args);
    if (typeof parsedArgs === 'string') return err(parsedArgs);
    const parsedExpect = parseAssertExpect(expect);
    if (typeof parsedExpect === 'string') return err(parsedExpect);
    if (macroRecorder.isReplaying(ctx.doc)) return err('A replay is running on this document — wait for it');
    const measured = await runGeometryCheck(this.viewer, parsedArgs);
    let macro = ctx.book.macros.get(trimmed);
    if (!macro) {
      const active = getActiveAssetContext()?.doc;
      macro = {
        $schema: RV_MACRO_SCHEMA, name: trimmed,
        document: { ...(active?.id ? { id: active.id } : {}), name: ctx.name }, steps: [],
      };
      ctx.book.macros.set(trimmed, macro);
    }
    const step: RvMacroAssertStep = {
      kind: 'assert', check,
      args: { ...parsedArgs } as unknown as Record<string, unknown>,
      expect: parsedExpect,
      note: noteOf(parseMacroMeta({ _reason, _source, _confidence }), 'agent'),
      at: new Date().toISOString(),
    };
    macro.steps.push(step);
    ctx.book.touched = true;
    ctx.doc.markMetaDirty?.();
    const verdict = 'error' in measured ? measured.error : failedExpectation(measured, parsedExpect);
    return JSON.stringify({
      name: macro.name, step: macro.steps.length, check,
      passesNow: verdict === null,
      ...(verdict ? { reason: verdict } : {}),
      measured,
    });
  }

  @McpTool('Replay a macro line by line as a JOB: returns a jobId (poll web_macro_status, stop with web_macro_cancel). dryRun lists what would run. Failed lines go to the Problems panel. After consent, retry with fromStep=stoppedAtStep (0-based) to avoid repeating earlier steps.', { readOnly: false })
  async webMacroReplay(
    @McpParam('name', 'Macro name.') name: string,
    @McpParam('dryRun', 'Change nothing, list.', 'boolean', false) dryRun?: boolean,
    @McpParam('stopOnError', 'Default true.', 'boolean', false) stopOnError?: boolean,
    @McpParam('stopOnPartial', 'Default false.', 'boolean', false) stopOnPartial?: boolean,
    @McpParam('fromStep', 'Start at this 0-based step; integer >= 0, default 0. After consent use stoppedAtStep from web_macro_status.', 'integer', false, { minimum: 0, default: 0 }) fromStep = 0,
  ): Promise<string> {
    const ctx = this._book();
    if (typeof ctx === 'string') return err(ctx);
    const m = ctx.book.macros.get(String(name ?? '').trim());
    if (!m) return err(`No macro "${name}" in this document`, { macros: [...ctx.book.macros.keys()] });
    if (!validMacroFromStep(fromStep, m.steps.length)) return err('fromStep must be an integer >= 0 naming a macro step');
    for (const step of m.steps) {
      if (step.kind !== 'command') continue;
      const refusal = gatewayOutdatedRefusal(step.command);
      if (refusal) return JSON.stringify(refusal);
    }
    if (dryRun) return JSON.stringify({ name: m.name, dryRun: true, steps: dryRunLines(m, fromStep) });
    if (macroRecorder.isRecordingFor(ctx.doc)) {
      return err('A recording is running on this document — stop it first (a replay is never recorded)');
    }
    let job: MacroJob;
    try {
      job = macroJobs.create('replay', m.name, documentKeyOf(ctx.doc), m.steps.length - fromStep);
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e));
    }
    const rules: StopRules = { stopOnError: stopOnError !== false, stopOnPartial: stopOnPartial === true };
    void runReplayJob(job, m, ctx.doc, rules, this.viewer, fromStep);
    return JSON.stringify({ jobId: job.id, state: job.state, total: job.total, poll: 'web_macro_status' });
  }

  @McpTool('Progress and per-line report of a replay / batch job (state, counts, abortReason, concurrentEdits). Without jobId: the newest.', { readOnly: true })
  async webMacroStatus(
    @McpParam('jobId', 'Job id.', 'string', false) jobId?: string,
  ): Promise<string> {
    const id = String(jobId ?? '').trim();
    const job = id ? macroJobs.get(id) : macroJobs.list().at(-1);
    if (!job) return err(id ? `Unknown job "${id}"` : 'No job has run in this tab');
    return JSON.stringify(jobSummary(job));
  }

  @McpTool('Cancel a running replay / batch job between two lines.', { readOnly: false })
  async webMacroCancel(
    @McpParam('jobId', 'Job id.') jobId: string,
  ): Promise<string> {
    const id = String(jobId ?? '').trim();
    const job = macroJobs.get(id);
    if (job?.kind === 'execute' && job.state === 'running' && !job.abort) {
      return JSON.stringify({ ok: false, jobId: id, kind: 'not-cancellable', error: `${job.name} cannot be cancelled — it runs to the end` });
    }
    if (!macroJobs.cancel(id)) {
      const job = macroJobs.get(id);
      return err(job ? `Job ${id} is already ${job.state}` : `Unknown job "${id}"`);
    }
    job?.abort?.abort();
    return JSON.stringify({ jobId: id, cancelRequested: true });
  }
}

// ─── Project folder ─────────────────────────────────────────────────────

/** The open project FOLDER (File System Access), or null — the public demo and delivered builds have none. */
async function projectFolder(): Promise<{ dir: FileSystemDirectoryHandle; writable: boolean } | null> {
  const { getProjectStore } = await import('../../core/project/project-store');
  const backend = getProjectStore().getBackend() as { writable?: boolean; directory?: FileSystemDirectoryHandle } | null;
  return backend?.directory ? { dir: backend.directory, writable: backend.writable === true } : null;
}

/**
 * The project-relative path of an import `source`: a bare name is a macro name
 * (`macroFilePath`), anything with a slash or a `.json` ending is a path. Null
 * for an absolute path or a `..` segment.
 */
export function macroSourcePath(source: string): string | null {
  const s = source.trim().replace(/\\/g, '/');
  if (!s) return null;
  if (!s.includes('/') && !s.toLowerCase().endsWith('.json')) return macroFilePath(s);
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) return null;
  const parts = s.split('/').filter((p) => p !== '' && p !== '.');
  if (!parts.length || parts.includes('..')) return null;
  return parts.join('/');
}

/** Read a JSON file below `dir` (any depth) through `readSettingsFile`. */
async function readProjectJson(
  dir: FileSystemDirectoryHandle, relPath: string,
): Promise<{ state: 'ok'; value: unknown } | { state: 'missing' | 'invalid' }> {
  const { tryGetSubfolder } = await import('../../core/engine/rv-local-filesystem');
  const { readSettingsFile } = await import('../../core/project/rv-project-storage');
  const parts = relPath.split('/');
  const file = parts.pop() as string;
  let cur: FileSystemDirectoryHandle = dir;
  for (const p of parts) {
    const next = await tryGetSubfolder(cur, p);
    if (!next) return { state: 'missing' };
    cur = next;
  }
  try { await cur.getFileHandle(file); } catch { return { state: 'missing' }; }
  const value = await readSettingsFile(cur, file);
  return value === null ? { state: 'invalid' } : { state: 'ok', value };
}

/** At most this many folder files are listed (a macros folder is small; the cap keeps a stray folder cheap). */
const MACRO_FILE_LIST_CAP = 200;

/** `macros/*.macro.json` of the project folder whose macro is not in `inBook` (web_macro_list files). */
async function listMacroFiles(inBook: ReadonlySet<string>): Promise<{ files: Array<Record<string, unknown>>; filesNote?: string }> {
  let folder: Awaited<ReturnType<typeof projectFolder>>;
  try { folder = await projectFolder(); } catch { folder = null; }
  if (!folder) return { files: [], filesNote: 'No project folder is open — import a macro inline with web_macro_import json.' };
  const { tryGetSubfolder } = await import('../../core/engine/rv-local-filesystem');
  const sub = await tryGetSubfolder(folder.dir, 'macros');
  if (!sub) return { files: [], filesNote: 'The project folder has no macros/ folder.' };
  const names: string[] = [];
  for await (const [entry, handle] of (sub as unknown as { entries(): AsyncIterable<[string, { kind: string }]> }).entries()) {
    if (handle.kind === 'file' && entry.toLowerCase().endsWith('.macro.json')) names.push(entry);
  }
  names.sort();
  const files: Array<Record<string, unknown>> = [];
  for (const entry of names.slice(0, MACRO_FILE_LIST_CAP)) {
    const path = `macros/${entry}`;
    const read = await readProjectJson(folder.dir, path);
    const macro = read.state === 'ok' ? normalizeMacro(read.value) : null;
    if (!macro) { files.push({ path, error: 'not a valid macro' }); continue; }
    if (!inBook.has(macro.name)) files.push({ name: macro.name, path, steps: macro.steps.length });
  }
  return names.length > MACRO_FILE_LIST_CAP
    ? { files, filesNote: `Only the first ${MACRO_FILE_LIST_CAP} of ${names.length} files are listed.` }
    : { files };
}

// ─── Replay ─────────────────────────────────────────────────────────────
