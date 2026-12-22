// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2641 9.6: pure ceiling fixtures and real Git reference-state fixtures. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error -- plain Node .mjs implementation, no declarations.
import { checkCeilings, START_CEILINGS } from '../scripts/lib/bundle-budget-ceiling.mjs';
import { REDACTION_PLACEHOLDER, redactRegisterNames } from '../scripts/lib/customer-register.mjs';
// @ts-expect-error -- plain Node .mjs implementation, no declarations.
import { fileAtReference } from '../scripts/lib/git-reference-state.mjs';

type Pair = { budgetBytes: number; measuredBytes: number };
type Repin = { date: string; commit: string; kind: 'repin' | 'relocation'; before: Pair; after: Pair;
  plan?: string; planDeltaBytes?: number; whyEager?: string };
type Approval = { pin: string; fromBytes: number; toBytes: number; approvedBy?: string; date: string; reason: string };
type Pin = Pair & { ceilingBytes?: number; repins?: Repin[]; reserveBytes?: number };
type Budgets = { pins: Record<string, Pin>; ceilingApprovals?: Approval[] };
type Reference = { status: string; ref?: string; json?: Budgets; error?: string };
type Violation = { rule: string; message: string };
const directories: string[] = [];
afterAll(() => { for (const dir of directories) rmSync(dir, { recursive: true, force: true }); });
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const values = (pin: Pair): Pair => ({ budgetBytes: pin.budgetBytes, measuredBytes: pin.measuredBytes });
const baseline = (): Budgets => ({ ceilingApprovals: [], pins: {
  sample: { budgetBytes: 1050, measuredBytes: 1000, ceilingBytes: 1200, repins: [] },
} });
const legacy = (): Budgets => ({ pins: {
  'entry-chunk': { budgetBytes: 6000000, measuredBytes: 5850000 },
  'demo-entry-chunk': { budgetBytes: 5900000, measuredBytes: 5750000 },
  'eager-source-graph': { budgetBytes: 9683239, measuredBytes: 9682589 },
} });
function firstLanding(reference = legacy()): Budgets {
  const current = clone(reference);
  current.ceilingApprovals = [];
  for (const [id, pin] of Object.entries(current.pins)) {
    pin.ceilingBytes = START_CEILINGS[id] ?? pin.budgetBytes;
    pin.repins = [];
  }
  return current;
}
function entry(before: Pair, after: Pair, extra: Partial<Repin> = {}): Repin {
  return { date: '2026-12-05', commit: 'abcdef0', kind: 'repin', before: values(before), after: values(after),
    plan: 'plan-2641', planDeltaBytes: after.measuredBytes - before.measuredBytes,
    whyEager: 'The boot seam is required before a trigger can fire.', ...extra };
}
function changed(reference = baseline(), budgetBytes = 1100, measuredBytes = 1050): Budgets {
  const current = clone(reference);
  const pin = current.pins.sample;
  pin.repins!.push(entry(pin, { budgetBytes, measuredBytes }));
  Object.assign(pin, { budgetBytes, measuredBytes });
  return current;
}
function violations(current: Budgets, reference: Budgets | null, referenceStatus = 'ok'): Violation[] {
  return checkCeilings(current, reference, { referenceStatus }) as Violation[];
}
function red(current: Budgets, reference: Budgets, rule: string) {
  expect(violations(current, reference).some(item => item.rule === rule)).toBe(true);
}
const approval = (fromBytes = 1200, toBytes = 1250): Approval => ({ pin: 'sample', fromBytes, toBytes,
  approvedBy: 'thomas', date: '2026-12-05', reason: 'Explicit ceiling decision.' });

describe('bundle ceiling rules (9.6)', () => {
  it('accepts unchanged pins', () => {
    expect(violations(baseline(), baseline())).toEqual([]);
  });

  it('budget over its current ceiling turns red even with an approval', () => {
    const current = baseline();
    current.pins.sample.ceilingBytes = 1049;
    current.ceilingApprovals!.push(approval());
    red(current, baseline(), 'budget');
  });

  it('a pin over the ceiling without approvedBy turns red', () => {
    const reference = baseline();
    const current = changed(reference, 1250, 1200);
    current.pins.sample.ceilingBytes = 1250;
    const record = approval();
    delete record.approvedBy;
    current.ceilingApprovals!.push(record);
    red(current, reference, 'approval');
  });

  it('a ceiling raised against the reference without approval turns red', () => {
    const current = baseline();
    current.pins.sample.ceilingBytes = 1250;
    red(current, baseline(), 'approval');
  });

  it('an approval by someone other than thomas turns red', () => {
    const current = baseline();
    current.pins.sample.ceilingBytes = 1250;
    current.ceilingApprovals!.push({ ...approval(), approvedBy: 'orchestrator' });
    red(current, baseline(), 'approval');
  });

  it.each(['fromBytes', 'toBytes'] as const)('an approval with the wrong %s turns red', field => {
    const current = baseline();
    current.pins.sample.ceilingBytes = 1250;
    current.ceilingApprovals!.push({ ...approval(), [field]: 1240 });
    red(current, baseline(), 'approval');
  });

  it('an over-ceiling pin with a matching new thomas approval is green', () => {
    const reference = baseline();
    const current = changed(reference, 1250, 1200);
    current.pins.sample.ceilingBytes = 1250;
    current.ceilingApprovals!.push(approval());
    expect(violations(current, reference)).toEqual([]);
  });

  it('a historical approval cannot be reused for a new raise', () => {
    const reference = baseline();
    reference.ceilingApprovals!.push(approval());
    const current = clone(reference);
    current.pins.sample.ceilingBytes = 1250;
    red(current, reference, 'approval');
  });

  it.each(['edit', 'delete', 'reorder'])('ceiling approval history cannot %s reference entries', action => {
    const reference = baseline();
    reference.ceilingApprovals!.push(approval(1100, 1150), approval(1150, 1200));
    const current = clone(reference);
    if (action === 'edit') current.ceilingApprovals![0].reason = 'Changed history';
    if (action === 'delete') current.ceilingApprovals!.shift();
    if (action === 'reorder') current.ceilingApprovals!.reverse();
    red(current, reference, 'approval');
  });

  it('budget and measured rise with empty repins turns red', () => {
    const current = changed();
    current.pins.sample.repins = [];
    red(current, baseline(), 'repin');
  });

  it('a measurement-only change also needs a re-pin', () => {
    const current = baseline();
    current.pins.sample.measuredBytes++;
    red(current, baseline(), 'repin');
  });

  it.each(['before', 'after'] as const)('a re-pin with a wrong %s turns red', field => {
    const current = changed();
    current.pins.sample.repins![0][field].measuredBytes++;
    red(current, baseline(), 'repin');
  });

  it.each(['edit', 'delete'])('an existing re-pin cannot be %s', action => {
    const reference = changed();
    const current = clone(reference);
    if (action === 'edit') current.pins.sample.repins![0].whyEager = 'Changed history';
    else current.pins.sample.repins = [];
    red(current, reference, 'repin');
  });

  it('an unchanged pin cannot append a round-trip chain', () => {
    const reference = baseline();
    const current = changed(reference);
    current.pins.sample.repins!.push(entry(current.pins.sample, reference.pins.sample));
    Object.assign(current.pins.sample, values(reference.pins.sample));
    red(current, reference, 'repin');
  });

  it.each(['plan', 'whyEager', 'planDeltaBytes'] as const)('an upward re-pin without %s turns red', field => {
    const current = changed();
    delete current.pins.sample.repins![0][field];
    red(current, baseline(), 'repin');
  });

  it('a fractional plan delta turns red', () => {
    const current = changed();
    current.pins.sample.repins![0].planDeltaBytes = 0.5;
    red(current, baseline(), 'repin');
  });

  it('a lowering needs no whyEager, plan or planDeltaBytes', () => {
    const current = changed(baseline(), 1000, 960);
    const record = current.pins.sample.repins![0];
    delete record.whyEager;
    delete record.plan;
    delete record.planDeltaBytes;
    expect(violations(current, baseline())).toEqual([]);
  });

  it('two re-pins in a row before one landing form a valid chain', () => {
    expect(violations(changed(changed(), 1150, 1100), baseline())).toEqual([]);
  });

  it('a gap between two new re-pins turns red', () => {
    const current = changed(changed(), 1150, 1100);
    current.pins.sample.repins![1].before.budgetBytes--;
    red(current, baseline(), 'repin');
  });

  it('a relocation with a positive budget delta turns red', () => {
    const current = changed();
    current.pins.sample.repins![0].kind = 'relocation';
    current.pins.sample.ceilingBytes = current.pins.sample.budgetBytes;
    red(current, baseline(), 'relocation');
  });

  it('a relocation that leaves its ceiling behind turns red', () => {
    const current = changed(baseline(), 1000, 950);
    current.pins.sample.repins![0].kind = 'relocation';
    red(current, baseline(), 'relocation');
  });

  it('a relocation followed by lower and upward re-pins must retain the relocation ceiling', () => {
    const reference = baseline();
    const relocated = changed(reference, 1000, 960);
    relocated.pins.sample.repins![0].kind = 'relocation';
    const current = changed(changed(relocated, 950, 920), 990, 950);
    red(current, reference, 'relocation');
    current.pins.sample.ceilingBytes = 1000;
    expect(violations(current, reference)).toEqual([]);
  });

  it('only the last new relocation sets the ceiling when later re-pins follow', () => {
    const reference = baseline();
    const first = changed(reference, 1000, 960);
    first.pins.sample.repins![0].kind = 'relocation';
    const second = changed(first, 950, 920);
    second.pins.sample.repins![1].kind = 'relocation';
    const current = changed(changed(second, 900, 870), 940, 900);
    current.pins.sample.ceilingBytes = 1000;
    red(current, reference, 'relocation');
    current.pins.sample.ceilingBytes = 950;
    expect(violations(current, reference)).toEqual([]);
  });

  it('a new matching thomas approval can raise the ceiling after a relocation', () => {
    const reference = baseline();
    const relocated = changed(reference, 1000, 960);
    relocated.pins.sample.repins![0].kind = 'relocation';
    const current = changed(relocated, 1080, 1040);
    current.pins.sample.ceilingBytes = 1100;
    red(current, reference, 'relocation');
    current.ceilingApprovals!.push(approval(1000, 1100));
    expect(violations(current, reference)).toEqual([]);
  });

  it('a historical approval cannot bypass a new relocation ceiling', () => {
    const reference = baseline();
    reference.ceilingApprovals!.push(approval(1000, 1100));
    const current = changed(reference, 1000, 960);
    current.pins.sample.repins![0].kind = 'relocation';
    current.pins.sample.ceilingBytes = 1100;
    red(current, reference, 'relocation');
  });

  it('a relocation already in the reference prefix does not reapply its ceiling', () => {
    const reference = changed(baseline(), 1000, 960);
    reference.pins.sample.repins![0].kind = 'relocation';
    reference.pins.sample.ceilingBytes = 1100;
    reference.ceilingApprovals!.push(approval(1000, 1100));
    expect(violations(changed(reference, 1050, 1010), reference)).toEqual([]);
    expect(violations(clone(reference), reference)).toEqual([]);
  });

  it.each([2400000, 10000])('a %i B relocation lowers the ceiling and keeps headroom green', reduction => {
    const reference = baseline();
    Object.assign(reference.pins.sample, { budgetBytes: 10000071, measuredBytes: 10000000, ceilingBytes: 10000071 });
    const measuredBytes = reference.pins.sample.measuredBytes - reduction;
    const reserveBytes = reduction === 2400000 ? Math.floor(measuredBytes * 0.05) : 71;
    const budgetBytes = measuredBytes + reserveBytes;
    const current = changed(reference, budgetBytes, measuredBytes);
    Object.assign(current.pins.sample, { ceilingBytes: budgetBytes, reserveBytes });
    current.pins.sample.repins![0].kind = 'relocation';
    delete current.pins.sample.repins![0].whyEager;
    expect(violations(current, reference)).toEqual([]);
    expect(current.pins.sample.budgetBytes).toBe(measuredBytes + reserveBytes);
    expect((budgetBytes - measuredBytes) / measuredBytes).toBeLessThanOrEqual(0.05);
    if (reduction === 10000) expect(reserveBytes).toBe(71);
  });

  it('first landing uses re-pinned reference entry budgets and only the eager ceiling is fixed', () => {
    const reference = legacy();
    const current = firstLanding(reference);
    expect(violations(current, reference)).toEqual([]);
    expect(START_CEILINGS).toEqual({ 'eager-source-graph': 9730110 });
    for (const id of ['entry-chunk', 'demo-entry-chunk']) {
      expect(current.pins[id].ceilingBytes).toBe(reference.pins[id].budgetBytes);
      expect(current.pins[id].repins).toEqual([]);
    }
    expect(current.pins['eager-source-graph'].ceilingBytes).toBe(9730110);
  });

  it('first landing can carry a valid re-pin chain against legacy pin values', () => {
    const reference = baseline();
    delete reference.pins.sample.ceilingBytes;
    delete reference.pins.sample.repins;
    const current = baseline();
    current.pins.sample.ceilingBytes = 1050;
    const lowered = changed(current, 1000, 960);
    expect(violations(lowered, reference)).toEqual([]);
  });

  it('a first landing cannot raise the fixed eager start ceiling', () => {
    const reference = legacy();
    const current = firstLanding(reference);
    current.pins['eager-source-graph'].ceilingBytes!++;
    red(current, reference, 'approval');
  });

  it('an absent reference file does not invent pins or impose reference ceiling comparisons', () => {
    const current = baseline();
    current.pins.sample.ceilingBytes = 10000000;
    expect(violations(current, null, 'absent')).toEqual([]);
  });

  it('an absent reference file accepts a valid chain without an invented starting pair', () => {
    const current = changed(changed(), 1150, 1100);
    expect(violations(current, null, 'absent')).toEqual([]);
    current.pins.sample.repins![1].before.budgetBytes--;
    expect(violations(current, null, 'absent').some(item => item.rule === 'repin')).toBe(true);
  });

  it('an absent reference file still enforces the ceiling, upward provenance and relocation rules', () => {
    const overCeiling = baseline();
    overCeiling.pins.sample.ceilingBytes = 1049;
    expect(violations(overCeiling, null, 'absent').some(item => item.rule === 'budget')).toBe(true);
    const upward = changed();
    delete upward.pins.sample.repins![0].whyEager;
    expect(violations(upward, null, 'absent').some(item => item.rule === 'repin')).toBe(true);
    const relocated = changed(baseline(), 1000, 960);
    relocated.pins.sample.repins![0].kind = 'relocation';
    expect(violations(relocated, null, 'absent').some(item => item.rule === 'relocation')).toBe(true);
  });

  describe('redaction of customer-register names in a reference entry (gitweb 6.11.5)', () => {
    // Synthetic register names; the real ones come from the private customer register.
    const NAMES = ['acmecorp', 'globex'];
    const WHY = 'Eager seam for the Acmecorp rollout and the ACMECORP freeze fix, see Globex note.';
    const landed = (): Budgets => {
      const reference = changed();
      reference.pins.sample.repins![0].whyEager = WHY;
      reference.ceilingApprovals = [{ ...approval(), reason: 'Raised for Acmecorp.' }];
      return reference;
    };
    const rewritten = (whyEager: string, reason = 'Raised for Acmecorp.'): Budgets => {
      const current = landed();
      current.pins.sample.repins![0].whyEager = whyEager;
      current.ceilingApprovals![0].reason = reason;
      return current;
    };
    const check = (current: Budgets, names: string[] = NAMES) =>
      checkCeilings(current, landed(), { referenceStatus: 'ok', redactionNames: names }) as Violation[];
    const redacted = `Eager seam for the ${REDACTION_PLACEHOLDER} rollout and the ${REDACTION_PLACEHOLDER} freeze fix, see ${REDACTION_PLACEHOLDER} note.`;

    it('the one redaction is the placeholder in place of every whole-word register name', () => {
      expect(redactRegisterNames(WHY, NAMES)).toBe(redacted);
      expect(redactRegisterNames('Acmecorporate and xglobex stay', NAMES)).toBe('Acmecorporate and xglobex stay');
    });

    it('accepts a reference re-pin and approval whose only change is that redaction', () => {
      expect(check(landed())).toEqual([]);
      expect(check(rewritten(redacted, `Raised for ${REDACTION_PLACEHOLDER}.`))).toEqual([]);
    });

    it('turns red without register names (community checkout): only equality passes', () => {
      expect(check(rewritten(redacted), []).some(item => item.rule === 'repin')).toBe(true);
    });

    it.each([
      ['a partial redaction', `Eager seam for the ${REDACTION_PLACEHOLDER} rollout and the ACMECORP freeze fix, see ${REDACTION_PLACEHOLDER} note.`],
      ['another placeholder', 'Eager seam for the a customer rollout and the a customer freeze fix, see a customer note.'],
      ['a redaction plus one more changed word', redacted.replace('freeze', 'hang')],
      ['a redaction of a word that is no register name', redacted.replace('Eager', REDACTION_PLACEHOLDER)],
      ['a plain rewrite', 'Something else entirely.'],
    ])('turns red for %s', (_label, whyEager) => {
      expect(check(rewritten(whyEager)).some(item => item.rule === 'repin')).toBe(true);
    });

    it('turns red when a redacted entry also changes a number', () => {
      const current = rewritten(redacted);
      const record = current.pins.sample.repins![0];
      record.planDeltaBytes = (record.planDeltaBytes ?? 0) + 1;
      expect(check(current).some(item => item.rule === 'repin')).toBe(true);
    });

    it('turns red when a redacted entry gains or loses a field', () => {
      const added = rewritten(redacted);
      (added.pins.sample.repins![0] as Repin & { note?: string }).note = 'extra';
      expect(check(added).some(item => item.rule === 'repin')).toBe(true);
      const removed = rewritten(redacted);
      delete removed.pins.sample.repins![0].whyEager;
      expect(check(removed).some(item => item.rule === 'repin')).toBe(true);
    });

    it('turns red for an approval reason changed beyond the redaction', () => {
      expect(check(rewritten(redacted, 'Raised for a customer.')).some(item => item.rule === 'approval')).toBe(true);
    });
  });

  it('an exported tree still checks non-git rules', () => {
    expect(violations(baseline(), null, 'no-repo')).toEqual([]);
    const current = baseline();
    current.pins.sample.budgetBytes = 1201;
    expect(violations(current, null, 'no-repo').some(item => item.rule === 'budget')).toBe(true);
  });
});

const budgetPath = 'tests/bundle-budgets.json';
function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function save(root: string, budgets: Budgets) {
  const path = resolve(root, budgetPath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(budgets));
}
function commit(root: string, message: string): string {
  git(root, 'add', '.');
  git(root, 'commit', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}
function repo(withFile = true): string {
  const root = mkdtempSync(join(tmpdir(), 'rv-budget-reference-'));
  directories.push(root);
  git(root, 'init', '-b', 'main');
  writeFileSync(resolve(root, 'README'), 'Fixture');
  if (withFile) save(root, baseline());
  commit(root, 'Initial main');
  git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return root;
}
function reference(root: string, options = {}): Reference {
  return fileAtReference(root, budgetPath, options) as Reference;
}

describe('Git reference states (9.6)', { timeout: 60_000 }, () => {
  it('a branch compares against the merge base with origin/main', () => {
    const root = repo();
    const base = git(root, 'rev-parse', 'HEAD');
    git(root, 'checkout', '-b', 'feature/fixture');
    save(root, changed());
    commit(root, 'Branch pin');
    expect(reference(root)).toMatchObject({ status: 'ok', ref: base, json: baseline() });
  });

  it('an illegal raise already on main turns red against the predecessor', () => {
    const root = repo();
    const previous = git(root, 'rev-parse', 'HEAD');
    const current = baseline();
    current.pins.sample.ceilingBytes = 1250;
    save(root, current);
    commit(root, 'Illegal ceiling already landed');
    git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const state = reference(root);
    expect(state).toMatchObject({ status: 'ok', ref: previous });
    expect(violations(current, state.json!, state.status).some(item => item.rule === 'approval')).toBe(true);
  });

  it('first landing on a branch returns absent only for a readable tree without the file', () => {
    const root = repo(false);
    git(root, 'checkout', '-b', 'feature/first');
    save(root, baseline());
    commit(root, 'First pin file');
    expect(reference(root).status).toBe('absent');
  });

  it('git not available (missing binary) turns red', () => {
    const root = repo();
    const state = reference(root, { git: resolve(root, 'missing-git-binary') });
    expect(state.status).toBe('git-unavailable');
    expect(violations(baseline(), null, state.status).some(item => item.rule === 'reference')).toBe(true);
  });

  it('a missing main ref fails closed', () => {
    const root = repo();
    git(root, 'checkout', '-b', 'feature/no-main');
    git(root, 'branch', '-D', 'main');
    git(root, 'update-ref', '-d', 'refs/remotes/origin/main');
    expect(reference(root).status).toBe('error');
    expect(violations(baseline(), null, reference(root).status).length).toBeGreaterThan(0);
  });

  it('a main ancestor on a different branch fails closed', () => {
    const root = repo();
    const initial = git(root, 'rev-parse', 'HEAD');
    writeFileSync(resolve(root, 'README'), 'Main advances');
    commit(root, 'Advance main');
    git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(root, 'checkout', '-b', 'feature/stale', initial);
    expect(reference(root).status).toBe('error');
  });

  it('an exported subdirectory ignores a surrounding repository', () => {
    const parent = repo();
    const exported = resolve(parent, 'exported');
    mkdirSync(exported);
    expect(reference(exported, { git: 'missing-git-binary' })).toEqual({ status: 'no-repo' });
  });
});
