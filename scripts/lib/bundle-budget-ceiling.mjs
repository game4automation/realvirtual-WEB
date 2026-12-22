// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { isDeepStrictEqual } from 'node:util';
import { redactRegisterNames } from './customer-register.mjs';

/** Migration anchors: D7 fixes the eager ceiling to the 2026-12-04 budget plus 50,000 B. */
export const START_CEILINGS = Object.freeze({
  'eager-source-graph': 9730110,
});

const bytes = value => Number.isSafeInteger(value) && value >= 0;
const text = value => typeof value === 'string' && value.trim().length > 0;
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const pair = pin => ({ budgetBytes: pin?.budgetBytes, measuredBytes: pin?.measuredBytes });
const validPair = pin => pin && bytes(pin.budgetBytes) && bytes(pin.measuredBytes);

/**
 * `after` is `before` with nothing changed but customer names redacted (gitweb 6.11.5, Thomas
 * 2026-12-22): the same shape, the same keys, every number and flag equal, and every string either
 * unchanged or EXACTLY `redactRegisterNames(old, names)` — every whole-word occurrence of a register
 * name replaced by the one neutral placeholder, nothing else touched. Without names (no register,
 * e.g. a community checkout) only deep equality passes.
 */
export function equalOrRedacted(before, after, names = []) {
  if (isDeepStrictEqual(before, after)) return true;
  if (!names.length) return false;
  if (typeof before === 'string') return typeof after === 'string' && after === redactRegisterNames(before, names);
  if (Array.isArray(before)) {
    return Array.isArray(after) && before.length === after.length
      && before.every((item, index) => equalOrRedacted(item, after[index], names));
  }
  if (before && typeof before === 'object') {
    if (!after || typeof after !== 'object' || Array.isArray(after)) return false;
    const keys = Object.keys(before);
    return keys.length === Object.keys(after).length
      && keys.every(key => Object.hasOwn(after, key) && equalOrRedacted(before[key], after[key], names));
  }
  return false;
}

const prefix = (before, after, names = []) => before.length <= after.length
  && before.every((entry, index) => equalOrRedacted(entry, after[index], names));

/**
 * Pure validation. Exported trees ('no-repo') and absent reference files omit historical comparisons; local rules still run.
 * `redactionNames`: the checked customer-register names; a reference entry (re-pin or ceiling approval) may differ
 * from its current copy only by their redaction ({@link equalOrRedacted}).
 */
export function checkCeilings(current, reference, { referenceStatus = 'ok', redactionNames = [] } = {}) {
  const names = Array.isArray(redactionNames) ? redactionNames : [];
  const violations = [];
  const add = (rule, message) => violations.push({ rule, message });
  if (!['ok', 'absent', 'no-repo'].includes(referenceStatus)) {
    add('reference', `Cannot determine budget reference: ${referenceStatus}`);
  }
  if (referenceStatus === 'ok' && (!reference || !reference.pins)) {
    add('reference', 'The reference budget file has no pins');
  }
  const compare = referenceStatus === 'ok' && reference?.pins;
  if (!current?.pins || typeof current.pins !== 'object' || Array.isArray(current.pins)
    || !Object.keys(current.pins).length) {
    add('shape', 'The current budget file must contain pins');
    return violations;
  }
  const approvals = Array.isArray(current.ceilingApprovals) ? current.ceilingApprovals : [];
  const previousApprovals = compare ? reference.ceilingApprovals ?? [] : [];
  const newApprovals = Array.isArray(previousApprovals) ? approvals.slice(previousApprovals.length) : [];
  if (!Array.isArray(current.ceilingApprovals)) add('approval', 'ceilingApprovals must be an array');
  if (compare && (!Array.isArray(previousApprovals) || !prefix(previousApprovals, approvals, names))) {
    add('approval', 'ceilingApprovals must preserve the reference entries unchanged, in order');
  }
  for (const approval of approvals) {
    if (!approval || !current.pins[approval.pin] || !bytes(approval.fromBytes) || !bytes(approval.toBytes)
      || approval.toBytes <= approval.fromBytes || approval.approvedBy !== 'thomas'
      || !date(approval.date) || !text(approval.reason)) {
      add('approval', 'Each ceiling approval needs pin, fromBytes, toBytes, approvedBy: thomas, date and reason');
    }
  }
  if (compare) {
    for (const id of Object.keys(reference.pins)) {
      if (!current.pins[id]) add('shape', `${id}: the reference pin was deleted`);
    }
  }
  for (const [id, pin] of Object.entries(current.pins)) {
    if (!validPair(pin) || !bytes(pin?.ceilingBytes)) {
      add('shape', `${id}: budgetBytes, measuredBytes and ceilingBytes must be non-negative integers`);
      continue;
    }
    if (pin.budgetBytes > pin.ceilingBytes) add('budget', `${id}: budgetBytes exceeds ceilingBytes`);
    const entries = Array.isArray(pin.repins) ? pin.repins : [];
    if (!Array.isArray(pin.repins)) add('repin', `${id}: repins must be an array`);
    const previous = compare ? reference.pins[id] : null;
    const oldEntries = previous?.repins ?? [];
    const preservesPrefix = Array.isArray(oldEntries) && prefix(oldEntries, entries, names);
    const added = preservesPrefix ? entries.slice(oldEntries.length) : [];
    const approvedRaise = fromBytes => newApprovals.some(approval => approval?.pin === id
      && approval.fromBytes === fromBytes && approval.toBytes === pin.ceilingBytes
      && approval.approvedBy === 'thomas' && date(approval.date) && text(approval.reason));
    for (const [index, entry] of entries.entries()) {
      if (!entry || !date(entry.date) || !text(entry.commit) || !['repin', 'relocation'].includes(entry.kind)
        || !validPair(entry.before) || !validPair(entry.after)) {
        add('repin', `${id}: repins[${index}] has an invalid entry shape`);
        continue;
      }
      const delta = entry.after.budgetBytes - entry.before.budgetBytes;
      if (delta > 0 && (!text(entry.plan) || !Number.isInteger(entry.planDeltaBytes) || !text(entry.whyEager))) {
        add('repin', `${id}: an upward re-pin needs plan, integer planDeltaBytes and whyEager`);
      }
      if (entry.kind === 'relocation') {
        if (delta >= 0) add('relocation', `${id}: a relocation must lower the budget`);
      }
      if (index > 0 && !isDeepStrictEqual(entries[index - 1]?.after, entry.before)) {
        add('repin', `${id}: repins must form a gap-free before/after chain`);
      }
    }
    if (entries.length && !isDeepStrictEqual(entries.at(-1)?.after, pair(pin))) {
      add('repin', `${id}: the last re-pin must end at the current pin`);
    }
    const lastRelocation = [...added].reverse().find(entry => entry?.kind === 'relocation');
    if (validPair(lastRelocation?.after)) {
      const relocationCeiling = lastRelocation.after.budgetBytes;
      if (pin.ceilingBytes !== relocationCeiling
        && !(pin.ceilingBytes > relocationCeiling && approvedRaise(relocationCeiling))) {
        add('relocation', `${id}: the last new relocation must set ceilingBytes to its after.budgetBytes unless a new matching thomas approval raises it`);
      }
    }
    if (!compare) continue;
    if (!previous) {
      add('reference', `${id}: no reference pin exists`);
      continue;
    }
    const ceiling = previous.ceilingBytes ?? START_CEILINGS[id] ?? previous.budgetBytes;
    if (pin.ceilingBytes > ceiling) {
      if (!approvedRaise(ceiling)) {
        add('approval', `${id}: ceiling raised from ${ceiling} to ${pin.ceilingBytes} without a new matching thomas approval`);
      }
    }
    if (!preservesPrefix) {
      add('repin', `${id}: reference repins must be an unchanged prefix`);
      continue;
    }
    const changed = !isDeepStrictEqual(pair(previous), pair(pin));
    if (!changed && added.length) add('repin', `${id}: an unchanged pin must retain exactly the reference repins`);
    if (changed && (!added.length || !isDeepStrictEqual(added[0]?.before, pair(previous)))) {
      add('repin', `${id}: a changed pin needs a new chain starting at the reference budget and measurement`);
    }
  }
  return violations;
}
