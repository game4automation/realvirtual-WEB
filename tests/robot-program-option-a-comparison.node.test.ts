// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Position and joint regression against the original paths, independent of orientation formatting.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { normalizeGolden } from './helpers/robot-program-golden';

const directory = new URL('./fixtures/robot-program/', import.meta.url);
const files = ['abb-rapid-axis.mod', 'abb-rapid-cart.mod', 'sew-srlprg-axis.srlprg', 'sew-srlprg-cart.srlprg'];

describe('program pose conversion', () => {
  it.each(files)('%s keeps the original positions and joint moves', file => {
    const before = normalizeGolden(readFileSync(new URL(`before-option-a/${file}`, directory), 'utf8')).split('\n');
    const after = normalizeGolden(readFileSync(new URL(file, directory), 'utf8')).split('\n');
    const positions = (lines: string[]) => lines.flatMap(line => {
      const match = /robtarget \w+ := \[\[([^\]]+)\]|^LIN X := (.+?) RotZ :=/.exec(line);
      return match ? [match[1] ?? match[2]] : [];
    });
    expect(positions(before).length).toBeGreaterThan(0);
    expect(positions(after)).toEqual(positions(before));
    // D7 changes only the tool argument of these joint moves. Keep every other token.
    const joints = (lines: string[]) => lines.filter(line => /jointtarget|MoveAbsJ|PTP_J/.test(line))
      .map(line => line.replace(/^(\s*MoveAbsJ .*, )rv_tool;$/, '$1tool0;'));
    expect(joints(after)).toEqual(joints(before));
  });
});
