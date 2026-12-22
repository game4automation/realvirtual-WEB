// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Execution body of the existing coordinator, loaded only for a gated batch. */
import type { RvDocument, RvHistoryDirection, RvHistoryVerdict } from '../ops/rv-document';
import { freshOpId } from '../ops/rv-op-utils';
import { SIGNAL_RENAME_RECHECK_COMMAND, SIGNAL_RENAME_REPAIR_COMMAND } from '../hmi/problems-store';
import type { SignalRenameViewerLike } from './rv-signal-rename';
import type {
  SignalRenameApplyResult, SignalRenameEnvironment, SignalRenameFileSettle, SignalRenameJournalEntry,
} from './rv-signal-rename-coordinator';
import {
  prepareSignalRenameBatch, signalRenameBatchRefusal,
  type PreparedSignalRenameBatch, type SignalRenameBatchField, type SignalRenameBatchPlan,
} from './rv-signal-rename-batch';
import { moveSignalRenamePair, type SignalRenameJournalPair } from './rv-signal-rename-batch-connect';
import { trackedSignalOf } from './rv-signal-construction';
import { isReleased } from '../rv-release-gate';
import { beginSignalSyncWave, endSignalSyncWave } from './rv-signal-editor-sync';

type BatchEntry = SignalRenameJournalEntry & { pairs: SignalRenameJournalPair[] };
interface BatchRecord {
  entry: BatchEntry;
  plan: SignalRenameBatchPlan;
  prepared: PreparedSignalRenameBatch;
  env: SignalRenameEnvironment;
  reverse: boolean;
  mode: 'apply' | RvHistoryDirection;
  /** Successfully applied CONNECT indexes, in call order. Compensation pops from the end. */
  applied: number[];
  unknown?: { index: number; compensation: boolean };
  phase: boolean | null;
  /** Only while invoked inside that document's undo/redo queue. */
  initiator?: RvDocument;
  cause?: string;
  /** The gateway's persisted inverse failed its live work; there is no safe automatic retry. */
  inversePersistFailure?: string;
  triggerResult?: unknown;
}

const ORDER: Record<string, number> = { 'signal-name': 0, 'string-field': 1, 'operator-panel': 2,
  metadata: 3, 'plc-program': 4, 'signal-link': 5, 'placed-mapping': 6 };
const text = (e: unknown) => e instanceof Error ? e.message : String(e);
const problemId = (id: string) => `signal-rename-inconsistent:${id}`;

function replayTargets(r: BatchRecord, direction: RvHistoryDirection) {
  const targets = [...r.prepared.documents.keys()];
  return direction === 'undo' ? targets.reverse() : targets;
}

export class SignalRenameBatchExecution {
  private readonly records = new Map<string, BatchRecord>();
  busy = false;

  constructor(
    private readonly viewer: SignalRenameViewerLike,
    private readonly envProvider: () => SignalRenameEnvironment,
    private readonly journal: Map<string, SignalRenameJournalEntry>,
    private readonly attach: (doc: RvDocument) => void,
    private readonly settle: () => SignalRenameFileSettle | null,
  ) {}

  owns(id: string): boolean { return this.records.has(id); }
  private id(env: SignalRenameEnvironment): string { return env.newId?.() ?? `sr_${freshOpId()}`; }
  private locked(): boolean { return [...this.journal.values()].some(e => e.state === 'unknown'); }

  async apply(request: SignalRenameBatchPlan, opts: { confirmWireChange?: boolean }): Promise<SignalRenameApplyResult> {
    if (this.busy || this.locked()) return { status: 'refused', reason: 'Another signal rename is running or awaiting re-check.' };
    const plan = structuredClone(request);
    const store = this.viewer.signalStore;
    if (!store) return { status: 'refused', reason: 'No signal store.' };
    const refusal = signalRenameBatchRefusal(store, plan);
    if (refusal) return { status: 'refused', reason: refusal };
    if (plan.pairs.some(p => p.requiresWireConfirmation) && !opts.confirmWireChange) {
      return { status: 'refused', reason: 'The rename changes names on the wire — confirm the wire change first.' };
    }
    const provided = this.envProvider();
    const env = { ...provided, docs: { ...provided.docs } };
    const prepared = prepareSignalRenameBatch(this.viewer, env, plan, store);
    if ('reason' in prepared) return { status: 'refused', reason: prepared.reason };
    const targets = [...prepared.documents.keys()];
    // Own the transactions: never commit a CONNECT operation inside somebody else's edit.
    if ([env.docs.model, env.docs.overlay].some(t => t?.document.transactionOpen)) {
      return { status: 'refused', reason: 'Change Global or the placement name in a separate step.' };
    }
    const first = plan.pairs[0];
    const entry: BatchEntry = {
      id: this.id(env), oldName: first.oldName, newName: first.newName,
      pairs: plan.pairs.map(p => ({ oldName: p.oldName, newName: p.newName,
        forward: { state: 'open' }, backward: { state: 'open' } })),
      operationId: '', state: 'started', done: [], applied: false,
      renameRevisionBefore: first.renameRevision,
      before: {
        heads: Object.fromEntries(targets.map(t => [t.id, { ...t.document.historyHead(), redo: t.document.redoBranch() }])),
        placed: prepared.placed.map(s => ({ id: s.placedId!, mappings: structuredClone(s.prev as never[]) })),
        ...(prepared.historian ? { historian: [...(env.historian?.selected() ?? [])] } : {}),
      },
      docIds: targets.map(t => t.id),
    };
    const r: BatchRecord = { entry, plan, prepared, env, mode: 'apply', reverse: false, applied: [], phase: null };
    this.journal.set(entry.id, entry); this.records.set(entry.id, r);
    this.busy = true;
    try {
      this.announce(r, false);
      if (!await this.connect(r)) return this.result(r);
      try {
        // Waiting for CONNECT must not let a stale preview overwrite a newer local edit.
        const currentEnv = this.envProvider();
        if (currentEnv.docs.model?.document !== env.docs.model?.document || currentEnv.docs.overlay?.document !== env.docs.overlay?.document) {
          throw new Error('The editing document changed while CONNECT was being checked.');
        }
        for (const pair of plan.pairs) {
          const owners = store.registeredPaths(pair.oldName).filter(path => !path.startsWith('__iface__/'));
          if (owners.length !== pair.owners.length || owners.some(path => !pair.owners.includes(path))) {
            throw new Error(`The owners of "${pair.oldName}" changed while CONNECT was being checked.`);
          }
        }
        for (const [target, fields] of prepared.documents) {
          const before = entry.before.heads[target.id];
          const now = target.document.historyHead();
          if (target.document.transactionOpen || now.undoLen !== before.undoLen || now.redoLen !== before.redoLen || now.topId !== before.topId) {
            throw new Error(`The document "${target.document.name}" changed while CONNECT was being checked.`);
          }
          for (const f of fields) {
            const path = this.path(f);
            // Placement mappings may have been normalised to address form by routing.
            if (f.step.kind !== 'placed-mapping' && JSON.stringify(target.readField(path, f.step.componentType!, f.step.field!)) !== JSON.stringify(f.step.prev)) {
              throw new Error(`The field ${f.step.componentType}.${f.step.field} changed since the preview.`);
            }
          }
        }
        if (prepared.trigger) {
          const { step, node, target } = prepared.trigger;
          const path = this.viewer.registry?.getPathForNode(node);
          const current = step.kind === 'rename-node' ? node.name : path ? target.readField(path, step.componentType, step.field) : undefined;
          if (!path || JSON.stringify(current) !== JSON.stringify(step.prev)) throw new Error('The scope edit target changed while CONNECT was being checked.');
        }
        for (const [target, fields] of prepared.documents) {
          this.attach(target.document);
          beginSignalSyncWave(store);
          try { await target.document.withTransaction(`Rename ${plan.pairs.length} signal${plan.pairs.length === 1 ? '' : 's'}`, async () => {
            const before = entry.before.heads[target.id], now = target.document.historyHead();
            if (now.undoLen !== before.undoLen || now.redoLen !== before.redoLen || now.topId !== before.topId) {
              throw new Error(`The document "${target.document.name}" changed before the rename transaction opened.`);
            }
            if (prepared.trigger?.target === target) {
              const { step, node } = prepared.trigger;
              const path = this.viewer.registry?.getPathForNode(node);
              if (!path) throw new Error('The scope edit target is no longer available.');
              if (step.kind === 'rename-node') r.triggerResult = await target.renameNode!(path, step.value);
              else if (step.unset) await target.unsetField!(path, step.componentType, step.field, step.prev);
              else await target.setField(path, step.componentType, step.field, step.value, step.prev);
            }
            for (const f of [...fields].sort((a, b) => ORDER[a.step.kind] - ORDER[b.step.kind])) {
              const s = f.step, path = this.path(f);
              try {
                if (s.kind === 'plc-program') {
                  const pair = plan.pairs[f.firstPairIndex];
                  await prepared.plc!.writePlcCode(target, path, String(s.value), plan.trigger
                    ? { prevCode: String(s.prev) } : { signal: pair.newName, absent: pair.oldName }, f.node);
                } else await target.setField(path, s.componentType!, s.field!, s.value, s.prev);
              } catch (e) { throw new Error(this.failure(r, f.firstPairIndex, text(e))); }
            }
          }, { isolated: true, meta: { journalId: entry.id }, beforeRollback: () => this.announce(r, true) });
          } finally { endSignalSyncWave(store); }
          if (!target.document.isHistoryTop(entry.id, 'undo')) throw new Error(`The rename entry of "${target.document.name}" was not recorded.`);
          entry.done.push(target.kind);
        }
        this.checkSources(r, false);
        for (const p of entry.pairs) store.renameSignal(p.oldName, p.newName);
        this.setValues(r, false);
        this.refreshBuffers(r, false);
      } catch (e) { r.cause = `Rename of ${plan.pairs.length} signals failed: ${text(e)}`; await this.recover(r); return this.result(r); }
      this.finish(r, 'commit');
      entry.state = 'committed'; entry.applied = true;
      this.heads(r);
      const fileError = await this.file(r);
      return fileError ? { status: 'partial', journalId: entry.id, reason: fileError } : this.result(r);
    } finally { this.busy = false; }
  }

  private path(f: SignalRenameBatchField): string {
    const path = this.viewer.registry?.getPathForNode(f.node);
    if (!path || this.viewer.registry?.getNode(path) !== f.node) throw new Error(`The rename target "${f.step.nodePath}" is no longer available.`);
    return path;
  }

  private checkSources(r: BatchRecord, reverse: boolean): void {
    if (!r.plan.trigger) return;
    for (const [index, nodes] of r.prepared.sources.entries()) {
      const pair = r.entry.pairs[index], expected = reverse ? pair.oldName : pair.newName;
      for (const node of nodes) {
        const path = this.viewer.registry?.getPathForNode(node);
        if (!path || trackedSignalOf(this.viewer.signalStore!, node)?.name !== expected
          || this.viewer.signalStore!.exactNameForPath(path) !== expected) {
          throw new Error(this.failure(r, index, 'The signal registration did not follow the scope edit.'));
        }
      }
    }
  }

  private announce(r: BatchRecord, reverse: boolean): void {
    if (r.phase === reverse) return;
    this.finish(r, 'abort'); r.phase = reverse;
    for (const p of r.entry.pairs) this.viewer.signalStore!.beginRename(reverse ? p.newName : p.oldName, reverse ? p.oldName : p.newName);
  }

  private finish(r: BatchRecord, outcome: 'commit' | 'abort'): void {
    if (r.phase === null) return;
    for (const p of r.entry.pairs) this.viewer.signalStore!.endRename(r.phase ? p.newName : p.oldName, r.phase ? p.oldName : p.newName, outcome);
    r.phase = null;
  }

  /** All previews use the original configuration; applications chain the resulting revisions. */
  private async connect(r: BatchRecord): Promise<boolean> {
    const indexes = r.plan.pairs.map((_, i) => i).filter(i => r.plan.pairs[i].steps.some(s => s.kind === 'connect'));
    if (r.reverse) indexes.reverse();
    let revision = r.mode === 'apply' ? r.plan.pairs[indexes[0]]?.renameRevision ?? null : r.entry.renameRevisionAfter ?? null;
    for (const index of indexes) {
      const op = this.id(r.env); r.entry.operationId = op;
      const move = await moveSignalRenamePair(r.env, r.entry.pairs[index], r.reverse, revision, op);
      if (move.kind === 'unknown') {
        r.unknown = { index, compensation: false }; r.cause = this.failure(r, index, 'CONNECT outcome is unknown.');
        this.unknown(r); return false;
      }
      if (move.kind === 'rejected') {
        r.cause = this.failure(r, index, move.reason); await this.recover(r); return false;
      }
      r.applied.push(index);
      if (!r.entry.done.includes('connect')) r.entry.done.push('connect');
      revision = move.kind === 'applied' ? move.revision : null;
      r.entry.renameRevisionAfter = revision;
      if (move.kind === 'failed-after-persist') {
        r.cause = this.failure(r, index, 'CONNECT persisted the rename but could not finish it (failed-after-persist).');
        await this.recover(r); return false;
      }
    }
    return true;
  }

  private failure(r: BatchRecord, index: number, reason: string): string {
    const p = r.entry.pairs[index];
    return `Rename of ${r.entry.pairs.length} signal${r.entry.pairs.length === 1 ? '' : 's'}, pair ${index + 1} ("${p.oldName}" → "${p.newName}"): ${reason}`;
  }

  /** Unknown inverse calls suspend here; completed inverse pairs are never repeated. */
  private async recover(r: BatchRecord, knownConnectError?: string): Promise<void> {
    let connectError = knownConnectError;
    while (!connectError && r.applied.length) {
      const index = r.applied.at(-1)!;
      const op = this.id(r.env); r.entry.operationId = op;
      const move = await moveSignalRenamePair(r.env, r.entry.pairs[index], !r.reverse, null, op);
      if (move.kind === 'unknown') { r.unknown = { index, compensation: true }; this.unknown(r); return; }
      if (move.kind === 'failed-after-persist') {
        r.applied.pop();
        r.inversePersistFailure = this.failure(r, index, 'CONNECT inverse failed after persist; its live state needs repair.');
        continue;
      }
      if (move.kind === 'rejected') {
        connectError = this.failure(r, index, move.reason);
        break;
      }
      r.applied.pop(); r.entry.renameRevisionAfter = move.revision;
    }
    const failures: string[] = [];
    this.announce(r, !r.reverse);
    const back = r.reverse ? 'redo' : 'undo';
    for (const target of replayTargets(r, back)) {
      try {
        if (target.document.isHistoryTop(r.entry.id, back)) {
          const run = () => target.document.replayHistory(r.entry.id, back);
          if (target.document === r.initiator) await run(); else await target.document.runExclusive(run);
        }
        if (r.mode === 'apply') target.document.restoreRedoBranch(r.entry.before.heads[target.id].redo);
      } catch (e) { failures.push(`Document "${target.document.name}": ${text(e)}`); }
    }
    try {
      for (const p of r.entry.pairs) this.viewer.signalStore!.renameSignal(r.reverse ? p.oldName : p.newName, r.reverse ? p.newName : p.oldName);
    } catch (e) { failures.push(`Signal store: ${text(e)}`); }
    try { this.setValues(r, !r.reverse); } catch (e) { failures.push(`Bindings: ${text(e)}`); }
    try { this.refreshBuffers(r, !r.reverse); } catch (e) { failures.push(`PLC buffers: ${text(e)}`); }
    this.finish(r, 'commit');
    for (const target of r.prepared.documents.keys()) {
      const head = target.document.historyHead();
      if (r.mode === 'apply') {
        const before = r.entry.before.heads[target.id];
        if (head.undoLen !== before.undoLen || head.topId !== before.topId) failures.push(`Document "${target.document.name}" did not return to its original history head.`);
      } else if (!target.document.isHistoryTop(r.entry.id, r.reverse ? 'undo' : 'redo')) {
        failures.push(`Document "${target.document.name}" did not return to its original history head.`);
      }
    }
    if (connectError) failures.push(connectError);
    if (r.inversePersistFailure) failures.push(r.inversePersistFailure);
    r.entry.error = [r.cause, ...failures].filter(Boolean).join(' — ');
    if (failures.length) {
      r.entry.state = 'inconsistent'; r.entry.pendingRepair = r.applied.length || r.inversePersistFailure ? ['connect'] : [];
      this.problem(r, false);
    } else {
      r.entry.state = r.mode === 'apply' ? 'aborted' : 'committed';
      r.env.problems?.clear(problemId(r.entry.id));
      if (r.mode === 'apply') r.entry.applied = false;
      await this.file(r);
    }
  }

  private setValues(r: BatchRecord, reverse: boolean): void {
    const placed = reverse ? r.entry.before.placed ?? [] : r.prepared.placed.map(s => ({ id: s.placedId!, mappings: s.value as never[] }));
    for (const p of placed) r.env.placed!.update!(p.id, structuredClone(p.mappings));
    const historian = reverse ? r.entry.before.historian : r.prepared.historian?.value as string[] | undefined;
    if (historian) r.env.historian!.setSelected([...historian]);
  }

  private refreshBuffers(r: BatchRecord, reverse: boolean): void {
    for (const fields of r.prepared.documents.values()) for (const f of fields) {
      if (f.step.kind === 'plc-program') r.prepared.plc?.refreshBuffer?.(this.path(f),
        String(reverse ? f.step.prev : f.step.value), String(reverse ? f.step.value : f.step.prev));
    }
  }

  private heads(r: BatchRecord): void {
    r.entry.after = { heads: Object.fromEntries([...r.prepared.documents.keys()].map(t => {
      const h = t.document.historyHead(); return [t.id, { undoLen: h.undoLen, topId: h.topId ?? '' }];
    })) };
  }

  async historyMove(id: string, direction: RvHistoryDirection, initiator: RvDocument): Promise<RvHistoryVerdict> {
    if (!isReleased('signals.placementLocal')) return 'refused';
    const r = this.records.get(id);
    if (!r || this.busy || this.locked() || r.entry.state !== 'committed' || r.entry.applied !== (direction === 'undo')) return 'refused';
    for (const t of r.prepared.documents.keys()) {
      if (!t.document.isHistoryTop(id, direction)) return 'refused';
      if (direction === 'undo') {
        const head = t.document.historyHead(), wanted = r.entry.after?.heads[t.id];
        if (wanted && (head.undoLen !== wanted.undoLen || head.topId !== wanted.topId)) return 'refused';
      }
    }
    r.env = this.envProvider(); r.mode = direction; r.reverse = direction === 'undo';
    r.applied = []; r.initiator = initiator; r.cause = undefined;
    this.busy = true;
    try {
      this.announce(r, r.reverse);
      if (!await this.connect(r)) return 'refused';
      try {
        for (const t of replayTargets(r, direction)) {
          const run = () => t.document.replayHistory(id, direction);
          if (t.document === initiator) await run(); else await t.document.runExclusive(run);
        }
        this.checkSources(r, r.reverse);
        for (const p of r.entry.pairs) this.viewer.signalStore!.renameSignal(r.reverse ? p.newName : p.oldName, r.reverse ? p.oldName : p.newName);
        this.setValues(r, r.reverse); this.refreshBuffers(r, r.reverse);
      } catch (e) { r.cause = text(e); await this.recover(r); return 'refused'; }
      this.finish(r, 'commit'); r.entry.applied = direction === 'redo';
      if (direction === 'redo') this.heads(r);
      await this.file(r); return 'handled';
    } finally { r.initiator = undefined; this.busy = false; }
  }

  private unknown(r: BatchRecord): void {
    this.finish(r, 'abort'); r.entry.state = 'unknown';
    r.entry.error = r.unknown ? this.failure(r, r.unknown.index,
      `${r.unknown.compensation ? 'Inverse CONNECT' : 'CONNECT'} outcome is unknown. ${r.cause ?? ''}`) : r.cause;
    this.problem(r, true);
  }

  private problem(r: BatchRecord, unknown: boolean): void {
    r.env.problems?.report({ id: problemId(r.entry.id), code: 'signal-rename-inconsistent', severity: 'error',
      title: `Rename of ${r.entry.pairs.length} signals: ${unknown ? 'CONNECT outcome unknown' : 'inconsistent state'}`,
      detail: r.entry.error ?? 'Not every part of the batch could be restored.',
      action: { label: unknown ? 'Re-check' : 'Repair', commandId: unknown ? SIGNAL_RENAME_RECHECK_COMMAND : SIGNAL_RENAME_REPAIR_COMMAND,
        args: { journalId: r.entry.id } },
    });
  }

  async recheck(id: string): Promise<SignalRenameJournalEntry['state'] | null> {
    const r = this.records.get(id);
    if (!isReleased('signals.placementLocal')) return r?.entry.state ?? null;
    if (!r || !r.unknown || this.busy) return r?.entry.state ?? null;
    this.busy = true;
    try {
      const pending = r.unknown, reverse = pending.compensation ? !r.reverse : r.reverse;
      const pair = r.entry.pairs[pending.index], leg = reverse ? pair.backward : pair.forward;
      let status = null;
      try { status = await r.env.connect?.fetchStatus(leg.operationId!) ?? null; } catch { /* keep lock */ }
      if (status === null || status === 'pending') return r.entry.state;
      const moved = status === 'committed' || status === 'failed-after-persist';
      leg.state = moved ? 'applied' : 'open';
      if (pending.compensation && moved) {
        r.applied.pop();
        if (status === 'failed-after-persist') r.inversePersistFailure = this.failure(r, pending.index, 'CONNECT inverse failed after persist; its live state needs repair.');
      }
      if (!pending.compensation && moved) r.applied.push(pending.index);
      r.unknown = undefined;
      // Re-check never resumes the originally requested edit: it restores the batch.
      await this.recover(r, pending.compensation && status === 'rejected'
        ? this.failure(r, pending.index, 'CONNECT rejected the inverse rename.') : undefined);
      return r.entry.state;
    } finally { this.busy = false; }
  }

  async repair(id: string): Promise<SignalRenameJournalEntry['state'] | null> {
    const r = this.records.get(id);
    if (!isReleased('signals.placementLocal')) return r?.entry.state ?? null;
    if (!r || r.entry.state !== 'inconsistent' || this.busy || this.locked()) return r?.entry.state ?? null;
    this.busy = true;
    try { await this.recover(r); return r.entry.state; } finally { this.busy = false; }
  }

  private async file(r: BatchRecord): Promise<string | null> {
    if (!r.entry.done.includes('connect')) return null;
    let result;
    try { result = await this.settle()?.(); } catch (e) { result = { ok: false, reason: text(e) }; }
    if (!result) return null;
    r.entry.fileSaved = result.ok;
    const error = result.ok ? null : `CONNECT project file not saved: ${result.reason ?? 'not saved'}`;
    if (error) r.entry.error = error;
    return error;
  }

  private result(r: BatchRecord): SignalRenameApplyResult {
    return { status: r.entry.state === 'started' ? 'aborted' : r.entry.state, journalId: r.entry.id,
      ...(r.entry.state === 'committed' && r.triggerResult !== undefined ? { triggerResult: r.triggerResult } : {}),
      ...(r.entry.error ? { reason: r.entry.error } : {}) };
  }
}
