// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { componentFieldErrors, componentFieldRefusal } from '../src/core/engine/rv-component-registry';
import { registerFieldCandidateCheck } from '../src/core/engine/rv-field-candidate-checks';

it.each([false, true])('preserves independent refusal rules and priority when the primary activates first=%s', primaryFirst => {
  const type = 'AdmissionOrderFixture';
  const primary = vi.fn((_data: Readonly<Record<string, unknown>>, changes: Record<string, unknown>): Record<string, string> => changes.enabled === false ? { enabled: 'switch refusal' } : {});
  const before = vi.fn((_data: Readonly<Record<string, unknown>>, changes: Record<string, unknown>): Record<string, string> => Object.hasOwn(changes, 'ToolSocket') ? { ToolSocket: 'socket refusal' } : {});
  const registerPrimary = () => registerFieldCandidateCheck(type, primary);
  const registerBefore = () => registerFieldCandidateCheck(type, before, { before: true });
  const cleanups = primaryFirst ? [registerPrimary(), registerBefore()] : [registerBefore(), registerPrimary()];
  try {
    expect(componentFieldErrors(type + '_2', {}, { ToolSocket: null, enabled: false })).toEqual({ ToolSocket: 'socket refusal' });
    expect(primary).not.toHaveBeenCalled();
    expect(componentFieldErrors(type, {}, { enabled: false })).toEqual({ enabled: 'switch refusal' });
    expect(componentFieldErrors(type, {}, { enabled: true })).toEqual({});
    expect(primary).toHaveBeenCalledTimes(2);
  } finally { cleanups.reverse().forEach(off => off()); }
  expect(componentFieldErrors(type, {}, {})).toBeUndefined();
});

it('does not remove a later precheck when an old cleanup is called again', () => {
  const type = 'AdmissionCleanupFixture';
  const old = registerFieldCandidateCheck(type, () => ({}), { before: true });
  old();
  const current = registerFieldCandidateCheck(type, () => ({ field: 'still protected' }), { before: true });
  try {
    old();
    expect(componentFieldRefusal(type, {}, { field: null })).toBe('still protected');
  } finally { current(); }
});

it('fails closed if a precheck throws before the primary check', () => {
  const type = 'AdmissionFailureFixture';
  const primary = vi.fn(() => ({}));
  const offPrimary = registerFieldCandidateCheck(type, primary);
  const offBefore = registerFieldCandidateCheck(type, () => { throw new Error('unavailable context'); }, { before: true });
  try {
    expect(componentFieldRefusal(type, {}, { field: null })).toBe('Component field validation failed');
    expect(primary).not.toHaveBeenCalled();
  } finally { offBefore(); offPrimary(); }
});

it('keeps all prechecks when a primary is replaced and an earlier primary is unregistered', () => {
  const type = 'AdmissionReplacementFixture';
  const old = registerFieldCandidateCheck(type, () => ({ old: 'old primary' }));
  const first = registerFieldCandidateCheck(type, (_data, changes) => changes.first ? 'first refusal' : {}, { before: true });
  const second = registerFieldCandidateCheck(type, (_data, changes): Record<string, string> => changes.second ? { second: 'second refusal' } : {}, { before: true });
  const current = registerFieldCandidateCheck(type, () => ({ primary: 'current primary' }));
  try {
    old();
    expect(componentFieldErrors(type, {}, { first: true, second: true })).toEqual({ '*': 'first refusal' });
    expect(componentFieldErrors(type, {}, { second: true })).toEqual({ second: 'second refusal' });
    expect(componentFieldErrors(type, {}, {})).toEqual({ primary: 'current primary' });
    current();
    expect(componentFieldErrors(type, {}, { second: true })).toEqual({ second: 'second refusal' });
    expect(componentFieldErrors(type, {}, {})).toEqual({});
  } finally { old(); current(); first(); second(); }
  expect(componentFieldErrors(type, {}, {})).toBeUndefined();
});

it('resolves exact and base-type primary checks and prechecks independently', () => {
  const type = 'AdmissionExactFixture';
  const base = registerFieldCandidateCheck(type, () => 'base primary');
  const before = registerFieldCandidateCheck(type, (_data, changes) => changes.block ? 'base precheck' : {}, { before: true });
  const exact = registerFieldCandidateCheck(type + '_2', () => 'exact primary');
  const exactBefore = registerFieldCandidateCheck(type + '_3', (_data, changes) => changes.block ? 'exact precheck' : {}, { before: true });
  try {
    expect(componentFieldRefusal(type + '_2', {}, { block: true })).toBe('base precheck');
    expect(componentFieldRefusal(type + '_2', {}, {})).toBe('exact primary');
    expect(componentFieldRefusal(type + '_3', {}, { block: true })).toBe('exact precheck');
    expect(componentFieldRefusal(type + '_3', {}, {})).toBe('base primary');
  } finally { exactBefore(); exact(); before(); base(); }
});
