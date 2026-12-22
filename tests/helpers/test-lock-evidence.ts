// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';

interface EvidenceRecord { ev: string; file?: string; spec?: string }
interface RecordSource<T extends EvidenceRecord = EvidenceRecord> { records(): T[] }

/** A reused PID's older files belong to earlier runs; choose this run's earliest timestamp. */
export function pickProgressFile(names: readonly string[], pid: number, startedAt: number): string | undefined {
  const prefix = `rv-test-lock-progress-${pid}-`;
  let picked: string | undefined;
  let earliest = Infinity;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.jsonl')) continue;
    const timestamp = name.slice(prefix.length, -'.jsonl'.length);
    if (!timestamp || /\D/.test(timestamp)) continue;
    const at = Number(timestamp);
    if (Number.isFinite(at) && at >= startedAt && at < earliest) {
      picked = name;
      earliest = at;
    }
  }
  return picked;
}

/** Separate reporter channels may deliver the fail line before the module-start record. */
export function hasModuleStartRecord(records: readonly EvidenceRecord[]): boolean {
  return records.some((r) => r.ev === 'module-start');
}

/** The module-start record must arrive while the run is still going. */
export function expectModuleStartEvidence(progressOf: RecordSource): void {
  const before = progressOf.records().map((r) => r.ev);
  expect(before).toContain('module-start');
  expect(before).not.toContain('run-end'); // the run is still going: the line came live, not from the end
}

/** Subscribe before awaiting exit: close marks the end of the child's output streams. */
export function outputClosed(child: ChildProcess): Promise<void> {
  return new Promise<void>(resolve => { child.once('close', () => resolve()); });
}

/**
 * The stall-cause, lock-release and final FAILED log events replace the elapsed-time bound.
 * Call after output closes; exit 123 and the free lock are still asserted by the caller.
 */
export function expectStallLimitEvidence(w: { output(): string }): void {
  const out = w.output();
  const lines = out.trim().split(/\r?\n/);
  const stalled = lines.findIndex((line) => line.startsWith('[test-lock] no test progress') && line.includes('ending the test tree'));
  const released = lines.findIndex((line) => line.startsWith('[test-lock] released '));
  expect(stalled).toBeGreaterThanOrEqual(0);
  expect(lines[stalled]).toMatch(/no test progress for \d+\.\d min \(RV_TEST_STALL_MINUTES=0\.03; last event file-end a at /);
  expect(released).toBeGreaterThan(stalled);
  expect(lines.length - 1).toBeGreaterThan(released);
  expect(out).not.toContain('no test file started within');
  expect(out).not.toContain('ran for RV_TEST_FILE_TIMEOUT_SECONDS=');
  expect(out).not.toContain('no test file event for RV_TEST_FILE_TIMEOUT_SECONDS=');
  expect(out).not.toContain('run exceeded RV_TEST_MAX_RUNTIME_MINUTES=');
  expect(w.output()).toContain('files started but not finished: b; not started: 0');
  expect(w.output()).toContain('last event file-end a at ');
  expect(w.output().match(/ending the test tree/g)).toHaveLength(1);
  expect(w.output().trim().split('\n').at(-1)).toMatch(/^\[test-lock\] FAILED \(exit 123\): no test progress/);
}

/**
 * The hanging file's queued record and its neighbour's file-end replace an exit-time snapshot.
 * Independent forks have no barrier ensuring neighbour events follow the hanging file's queue
 * event; that still needs a fixture decision. Keep the F6 assertion at the call site: the note
 * must not appear when later neighbour events share one poll's receipt time.
 */
export function hasHangingFileAndNeighbourRecords(records: RecordSource): boolean {
  const all = records.records();
  return all.some((r) => r.ev === 'file-start' && r.spec === 'hang-second-file.fixture.test.mjs')
    && all.some((r) => r.ev === 'file-end' && r.spec === 'first-file.fixture.test.mjs');
}

/**
 * V1 evidence: the hanging file HAS a file-start with its spec, but never gets the plan-617
 * file-start (that hook does not fire for it) or a file-end. The neighbour must finish.
 */
export function expectHangingFileRecords(records: RecordSource): void {
  const all = records.records();
  const queued = all.filter((r) => r.ev === 'file-start' && r.spec === 'hang-second-file.fixture.test.mjs');
  expect(queued.length, JSON.stringify(all)).toBeGreaterThanOrEqual(1);
  expect(all.filter((r) => r.ev === 'file-start' && r.file === 'hang-second-file.fixture.test.mjs')).toEqual([]);
  expect(all.filter((r) => r.ev === 'file-end' && r.spec === 'hang-second-file.fixture.test.mjs')).toEqual([]);
  expect(all.some((r) => r.ev === 'file-end' && r.spec === 'first-file.fixture.test.mjs')).toBe(true);
}

/**
 * Both files' start/end records replace the exit-time snapshot. Their real-sleep margin still
 * needs a product or fixture decision: real sleep 5500 ms versus limit 10000 ms; actual loaded
 * spans are unknown without running. Terminal records also need retention/acknowledgement:
 * the wrapper deletes its progress JSONL on child exit, before a poll may see file-end.
 */
export function completedSlowFileRecords<T extends EvidenceRecord>(records: RecordSource<T>): T[] | null {
  const seen = records.records();
  return ['slow-file.fixture.test.mjs', 'slow-file-b.fixture.test.mjs'].every((spec) =>
    seen.some((r) => r.ev === 'file-start' && r.spec === spec)
      && seen.some((r) => r.ev === 'file-end' && r.spec === spec)) ? seen : null;
}

export function removeProgressFilesOf(procs: readonly { pid: number; startedAt: number }[], dir: string): void {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!procs.some((p) => pickProgressFile([name], p.pid, p.startedAt) !== undefined)) continue;
      try { fs.rmSync(path.join(dir, name), { force: true }); } catch { /* best effort */ }
    }
  } catch { /* temp directory unavailable, best effort */ }
}

/** Wait for evidence while the wrapper lives; polls every 25 ms; the enclosing test timeout is the only time bound. */
export async function waitWhileRunning<T>(what: string, w: { exited: Promise<unknown>; output(): string }, check: () => T | null | undefined | false, diagnostics: () => string = () => ''): Promise<T> {
  let exited = false;
  void w.exited.then(() => { exited = true; });
  for (;;) {
    const value = check();
    if (value) return value;
    if (exited) throw new Error(`wrapper exited while waiting for ${what}\n${diagnostics()}\n${w.output()}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

