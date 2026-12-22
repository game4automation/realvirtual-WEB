// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { isStIdentifier, isStPointName, suggestStIdentifier, uniqueStIdentifier } from '../src/core/engine/rv-st-identifier';
import { suggestMotionTargetVariable } from '../src/core/engine/rv-st-point-variable';

describe('shared IEC identifiers (plan-2665 P1)', () => {
  it.each(['END_IF', 'end_if', '_', 'P__Home', 'GVL.END_IF', 'GVL._', 'GVL.P__Home', '.P', 'GVL.', 'A.B.C'])
    ('rejects the explicit point name %s without repairing it', name => {
      expect(isStPointName(name)).toBe(false);
    });
  it.each(['P_Home', '_Home', 'GVL.P_Home'])('accepts %s', name => {
    expect(isStPointName(name)).toBe(true);
  });
  it.each(['', '__', '___', '1Home', 'P-Home', 'P Home', 'P[0]', 'GVL.P[0]', 'END_IF.P', 'P__GVL.Home', ' P_Home', 'P_Home '])
    ('rejects invalid syntax or qualifier %s', name => expect(isStPointName(name)).toBe(false));
  it('only accepts simple names for PROGRAM and GVL identifiers', () => {
    expect(isStIdentifier('P_Home')).toBe(true);
    expect(isStIdentifier('_Home')).toBe(true);
    expect(isStIdentifier('GVL.P_Home')).toBe(false);
  });
  it.each(['Home point', 'P__Home', '___', '###', '9 Home', 'END_IF', 'LREAL', 'GVL.Home'])
    ('normalizes suggestion %s to a deterministic valid simple identifier', label => {
      const suggestion = suggestStIdentifier(label, 'Point');
      expect(isStIdentifier(suggestion)).toBe(true);
      expect(suggestion).not.toContain('__');
      expect(suggestStIdentifier(label, 'Point')).toBe(suggestion);
    });
  it('collapses underscores and uses the caller fallback', () => {
    expect(suggestStIdentifier('P__Home', 'Point')).toBe('P_Home');
    expect(suggestStIdentifier('###', 'Point')).toBe('Point');
    expect(suggestStIdentifier('___', 'Point')).toBe('Point');
  });
  it('suffixes case-insensitive collisions deterministically without producing double underscores', () => {
    const used = new Set(['p_home', 'P_HOME_2']);
    expect(uniqueStIdentifier('P_Home', used)).toBe('P_Home_3');
    expect(uniqueStIdentifier('P_Home', new Set())).toBe('P_Home');
    expect(isStIdentifier(uniqueStIdentifier('Home_', new Set(['home_'])))).toBe(true);
    expect(uniqueStIdentifier('Home_', new Set(['home_']))).toBe('Home_2');
    expect(used).toEqual(new Set(['p_home', 'P_HOME_2']));
  });
  it.each(['_', 'P__Home', '###', 'END_IF'])('the existing point suggestion also repairs %s', label => {
    expect(isStPointName(suggestMotionTargetVariable(label))).toBe(true);
    expect(suggestMotionTargetVariable(label)).not.toContain('__');
  });
});
