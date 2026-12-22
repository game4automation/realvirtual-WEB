// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { intakeNativeBytesIfPresent } from '../../core/engine/rv-native-byte-admission';
import { isLoadedNativeMacro } from '../../core/engine/rv-native-loaded-macro';
import type { RVViewer } from '../../core/rv-viewer';
import { commandRegistry } from '../../core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered } from '../../core/hmi/editor-command-descriptors';
import { getSceneStore } from '../../core/hmi/scene/scene-store-ref';
import { reportProblem } from '../../core/hmi/problems-store';
import { isReplayableStatus, macroBookOf, macroJobs, macroRecorder, nativeConsentStopInfo, withLegacyImportDefaults,
  type MacroJob, type MacroJobReportLine, type RvMacro, type RvMacroAssertStep } from './rv-mcp-macro';
import { failedExpectation, isGeometryCheck, runGeometryCheck, type GeometryCheckArgs, type GeometryExpect } from './rv-mcp-check-tools';
import { isMacroCommand, runCommandStep, runWithDialogPolicy, shouldStop, stepDocumentOf,
  type StepDocument, type StopRules } from './rv-mcp-command-tools';
/** The problem code a failed replay line reports (F6). */
export const MACRO_STEP_FAILED = 'macro-step-failed';
/** One line of a dry run. */
interface DryRunLine {
  step: number; kind: 'command' | 'assert'; command?: string;
  args: Record<string, unknown>; reason?: string; source?: string;
  recordedStatus?: string; willRun: boolean; skipReason?: string;
}
/** Why a line is not run, or null when it is (M1/M3). */
function skipReasonOf(step: RvMacro['steps'][number]): string | null {
  if (step.kind === 'assert') return isGeometryCheck(step.check) ? null : `unknown check "${String(step.check)}"`;
  if (!isReplayableStatus(step.result.status)) return `recorded as ${step.result.status}`;
  const desc = commandRegistry.get(step.command);
  if (desc && !isMacroCommand(desc)) return 'not a macro command';
  return null;
}

/** The dry-run listing (`dryRun` changes nothing). */
export function dryRunLines(m: RvMacro, fromStep = 0): DryRunLine[] {
  return m.steps.map((s, i) => {
    const skip = skipReasonOf(s);
    return {
      step: i + 1, kind: s.kind,
      ...(s.kind === 'command' ? { command: s.command, recordedStatus: s.result.status } : {}),
      args: s.args,
      ...(s.note.reason ? { reason: s.note.reason } : {}),
      ...(s.note.source ? { source: s.note.source } : {}),
      willRun: skip === null,
      ...(skip ? { skipReason: skip } : {}),
    };
  }).slice(fromStep);
}

/** Validate before any line or job starts; offsets refer to the original macro. */
export function validMacroFromStep(fromStep: number, total: number): boolean {
  return Number.isInteger(fromStep) && fromStep >= 0 && (fromStep < total || fromStep === 0);
}

/** The job body: one line after the other, bound to the document it started on. */
async function executeReplayLines(
  job: MacroJob, macro: RvMacro, doc: StepDocument, rules: StopRules, viewer: RVViewer | undefined, signal?: AbortSignal, fromStep = 0,
): Promise<void> {
  const openId = viewer?.documentOpenId;
  const loaded = isLoadedNativeMacro(macro);
  macroRecorder.beginReplay(doc);
  const isScene = getSceneStore()?.document === doc;
  const root = viewer?.currentModelRoot;
  let lastSeq = doc.changeSeq;
  try {
    for (let i = fromStep; i < macro.steps.length; i++) {
      if (signal?.aborted) { macroJobs.finish(job, 'aborted', 'aborted'); return; }
      if (job.cancelRequested) { macroJobs.finish(job, 'cancelled'); return; }
      // M2: bound to document identity — a switch aborts.
      const current = stepDocumentOf(commandRegistry.captureContext(viewer));
      if (current !== doc || (isScene && viewer?.currentModelRoot !== root)) {
        macroJobs.finish(job, 'aborted', 'document-changed'); return;
      }
      const concurrentEdit = doc.changeSeq !== lastSeq;
      if (concurrentEdit) job.concurrentEdits++;
      const step = macro.steps[i];
      const skip = skipReasonOf(step);
      let line: MacroJobReportLine;
      if (skip) {
        line = { step: i + 1, kind: step.kind, ...(step.kind === 'command' ? { command: step.command } : {}), status: 'skipped', reason: skip };
      } else if (step.kind === 'assert') {
        line = await runAssertLine(step, i, viewer);
        if (line.status === 'failed') reportStepFailure(job, macro, i, line);
      } else {
        if (loaded) {
          const still = () => viewer?.documentOpenId === openId && viewer?.currentModelRoot === root
            && stepDocumentOf(commandRegistry.captureContext(viewer)) === doc && !signal?.aborted && !job.cancelRequested;
          const pending = intakeNativeBytesIfPresent(openId, {
            macros: [{ steps: [step] }],
            resolve: a => typeof a.address === 'string' ? viewer?.registry?.getNodeByAddress(a.address)
              : typeof a.path === 'string' ? viewer?.registry?.getNode(a.path) : null,
          }, false, still);
          if (pending) {
            await pending;
            if (!still()) { macroJobs.finish(job, 'aborted', 'document-changed'); return; }
          }
        }
        const outcome = await runWithDialogPolicy(() => runCommandStep({
          command: step.command, args: withLegacyImportDefaults(step.command, step.args), viewer, record: false, signal,
          ...(step.ikConfigurations?.length ? { ikConfigurations: step.ikConfigurations } : {}),
          ...(loaded ? { nativeCodeSource: 'loaded-macro' as const } : {}),
        }), [step.command]);
        line = {
          step: i + 1, kind: 'command', command: step.command, status: outcome.outcome.status,
          ...(outcome.outcome.kind === 'consent-required' ? { requestId: outcome.outcome.requestId, keys: outcome.outcome.keys, openId: outcome.outcome.openId } : {}),
          ...(outcome.outcome.reason ? { reason: outcome.outcome.reason } : {}),
          ...(outcome.outcome.kind ? { errorKind: outcome.outcome.kind } : {}),
          ...(outcome.outcome.created ? { created: outcome.outcome.created } : {}),
        };
        if (outcome.outcome.status === 'failed' && outcome.outcome.kind !== 'consent-required') reportStepFailure(job, macro, i, line);
      }
      if (signal?.aborted) { line.status = 'failed'; line.reason = 'aborted'; }
      if (concurrentEdit) line.concurrentEdit = true;
      job.report.push(line);
      job.done = job.report.length;
      lastSeq = doc.changeSeq;
      if (line.errorKind === 'consent-required' || line.status !== 'skipped' && shouldStop(line.status, rules)) break;
      // Let the bridge answer status / cancel calls between two lines.
      await new Promise<void>((r) => setTimeout(r, 0));
    }
    macroJobs.finish(job, signal?.aborted ? 'aborted' : 'done', signal?.aborted ? 'aborted' : undefined);
  } catch (e) {
    macroJobs.finish(job, 'aborted', e instanceof Error ? e.message : String(e));
  } finally {
    macroRecorder.endReplay(doc);
  }
}

/** Parse the `args` of an assertion: `{a, b, pose?, toleranceMm?}`, or the reason why not. */
export function parseAssertArgs(raw: unknown): GeometryCheckArgs | string {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return 'args must be a JSON object {a, b, pose?, toleranceMm?}'; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return 'args must be a JSON object {a, b, pose?, toleranceMm?}';
  const o = obj as Record<string, unknown>;
  const a = typeof o['a'] === 'string' ? o['a'].trim() : '';
  const b = typeof o['b'] === 'string' ? o['b'].trim() : '';
  if (!a || !b) return 'args needs the node paths a and b';
  const out: GeometryCheckArgs = { a, b };
  if (o['pose'] !== undefined && o['pose'] !== null) {
    const pose = o['pose'];
    if (typeof pose !== 'object' || Array.isArray(pose)) return 'args.pose must be an object {drive: position}';
    const p: Record<string, number> = {};
    for (const [k, v] of Object.entries(pose as Record<string, unknown>)) {
      const n = Number(v);
      if (!Number.isFinite(n)) return `args.pose value for "${k}" is not a number`;
      p[k] = n;
    }
    if (Object.keys(p).length) out.pose = p;
  }
  if (o['toleranceMm'] !== undefined && o['toleranceMm'] !== null) {
    const t = Number(o['toleranceMm']);
    if (!Number.isFinite(t) || t < 0) return 'args.toleranceMm must be a number >= 0';
    out.toleranceMm = t;
  }
  return out;
}

/** Parse the `expect` of an assertion: `{gapMm?: {min?, max?}, contact?}` with at least one rule. */
export function parseAssertExpect(raw: unknown): GeometryExpect | string {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return 'expect must be a JSON object {gapMm?:{min?,max?}, contact?}'; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return 'expect must be a JSON object {gapMm?:{min?,max?}, contact?}';
  const o = obj as Record<string, unknown>;
  const out: GeometryExpect = {};
  if (o['contact'] !== undefined) {
    if (typeof o['contact'] !== 'boolean') return 'expect.contact must be true or false';
    out.contact = o['contact'];
  }
  if (o['gapMm'] !== undefined) {
    const g = o['gapMm'];
    if (!g || typeof g !== 'object' || Array.isArray(g)) return 'expect.gapMm must be {min?, max?}';
    const gm: { min?: number; max?: number } = {};
    for (const k of ['min', 'max'] as const) {
      const v = (g as Record<string, unknown>)[k];
      if (v === undefined || v === null) continue;
      const n = Number(v);
      if (!Number.isFinite(n)) return `expect.gapMm.${k} must be a number`;
      gm[k] = n;
    }
    if (gm.min === undefined && gm.max === undefined) return 'expect.gapMm needs min and/or max';
    out.gapMm = gm;
  }
  if (out.contact === undefined && out.gapMm === undefined) return 'expect needs gapMm and/or contact';
  return out;
}

/** Measure one assertion line against `expect` (Phase 4: no longer skipped). */
async function runAssertLine(step: RvMacroAssertStep, index: number, viewer: RVViewer | undefined): Promise<MacroJobReportLine> {
  const base = { step: index + 1, kind: 'assert' as const, check: step.check };
  const args = parseAssertArgs(step.args);
  if (typeof args === 'string') return { ...base, status: 'failed', reason: args, errorKind: 'invalid-args' };
  const expect = parseAssertExpect(step.expect);
  if (typeof expect === 'string') return { ...base, status: 'failed', reason: expect, errorKind: 'invalid-args' };
  const r = await runGeometryCheck(viewer, args);
  if ('error' in r) return { ...base, status: 'failed', reason: r.error, errorKind: r.code };
  const verdict = failedExpectation(r, expect);
  const measured = { gapMm: r.gapMm, contact: r.contact, overlap: r.overlap, contained: r.contained };
  return verdict
    ? { ...base, status: 'failed', reason: verdict, errorKind: 'assertion-failed', measured }
    : { ...base, status: 'ok', measured };
}

function reportStepFailure(job: MacroJob, macro: RvMacro, index: number, line: MacroJobReportLine): void {
  const step = macro.steps[index];
  const path = step && typeof step.args['path'] === 'string'
    ? step.args['path'] as string
    : step && typeof step.args['a'] === 'string' ? step.args['a'] as string : undefined;
  try {
    reportProblem({
      id: `${MACRO_STEP_FAILED}:${job.id}:${index + 1}`,
      severity: 'error',
      code: MACRO_STEP_FAILED,
      title: `Macro "${macro.name}" step ${index + 1} failed: ${line.command ?? (line.check ? `assert ${line.check}` : '')}`,
      detail: `${line.reason ?? 'failed'} — args ${JSON.stringify(step?.args ?? {}).slice(0, 300)}`,
      ...(path ? { nodePath: path } : {}),
    });
  } catch { /* the report never breaks the job */ }
}

/** The job tool retains ownership of its registry entry. */
export function runReplayJob(job: MacroJob, macro: RvMacro, doc: StepDocument, rules: StopRules, viewer: RVViewer | undefined, fromStep = 0): Promise<void> {
  return executeReplayLines(job, macro, doc, rules, viewer, job.abort?.signal, fromStep);
}
function editorDocument(viewer: RVViewer): StepDocument | null {
  ensureEditorCommandsRegistered();
  commandRegistry.attachViewer(viewer);
  return stepDocumentOf(commandRegistry.captureContext(viewer));
}
/** Same open-document condition as McpMacroTools._book(). */
export function hasMacroEditor(viewer: RVViewer): boolean { return !!editorDocument(viewer); }
export interface MacroReplayReport {
  ok: boolean; reason?: string; lines: MacroJobReportLine[];
  stoppedAtStep?: number; completedSteps?: number; error?: string;
}
/** Await a replay inside an existing test job, without registering another job. */
export async function replayMacro(viewer: RVViewer, name: string, options: {
  signal: AbortSignal; stopOnError?: boolean; stopOnPartial?: boolean; fromStep?: number;
}): Promise<MacroReplayReport | 'no-editor'> {
  const doc = editorDocument(viewer);
  if (!doc) return 'no-editor';
  const book = macroBookOf(doc, () => viewer.currentModelRoot?.userData?.['realvirtual']);
  const macro = book.macros.get(name.trim());
  const failure = (reason: string): MacroReplayReport => ({ ok: false, reason,
    lines: [{ step: 0, kind: 'command', status: 'failed', reason }] });
  if (!macro) return failure(`No macro "${name}" in this document`);
  const fromStep = options.fromStep ?? 0;
  if (!validMacroFromStep(fromStep, macro.steps.length)) return failure('fromStep must be an integer >= 0 naming a macro step');
  if (macroRecorder.isRecordingFor(doc) || macroRecorder.isReplaying(doc)) return failure('macro-busy');
  // Local execution state only: never inserted into macroJobs (one job per document).
  const state: MacroJob = { id: 'test-replay', kind: 'replay', name, documentKey: '',
    total: macro.steps.length - fromStep, state: 'running', done: 0, report: [],
    startedAt: new Date().toISOString(), concurrentEdits: 0, cancelRequested: false };
  await executeReplayLines(state, macro, doc, { stopOnError: options.stopOnError !== false,
    stopOnPartial: options.stopOnPartial === true }, viewer, options.signal, fromStep);
  return { ok: state.state === 'done' && state.done === state.total && !state.report.some(l => !['ok', 'noop', 'skipped'].includes(l.status)),
    ...(state.abortReason ? { reason: state.abortReason } : {}), ...nativeConsentStopInfo(state.report), lines: state.report };
}
