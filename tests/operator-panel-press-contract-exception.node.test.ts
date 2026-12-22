// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * contract-commands-mcp rule 7 has exactly ONE exception: `operatorPanel.press`
 * runs the command bound to a panel button under its own class (`edit`), like
 * an operator's click (decision 2026-11-13, plan-2337 G5).
 *
 * This guard keeps the exception from spreading silently:
 *  1. the marker that names the exception appears in exactly one source file,
 *     the press command;
 *  2. that file dispatches the bound command through the registry (no direct
 *     call of an implementation);
 *  3. the contract (private sibling, when present) records the exception once
 *     and names only `operatorPanel.press`.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');
const SRC = join(ROOT, 'src');
const MARKER = 'contract-commands-mcp 7 exception';
const PRESS_FILE = 'src/core/hmi/operator-devices/operator-panel-commands.ts';
const CONTRACT = resolve(ROOT, '..', 'realvirtual-WebViewer-Private~', '.contracts', 'contract-commands-mcp.md');

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sourceFiles(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

describe('contract-commands-mcp 7 — the operatorPanel.press exception stays the only one', () => {
  it('only the press command carries the exception marker', () => {
    const carriers = sourceFiles(SRC)
      .filter((f) => readFileSync(f, 'utf8').includes(MARKER))
      .map((f) => relative(ROOT, f).replace(/\\/g, '/'));
    expect(carriers).toEqual([PRESS_FILE]);
  });

  it('the press command dispatches the bound command through the registry', () => {
    const text = readFileSync(join(ROOT, PRESS_FILE), 'utf8');
    expect(text).toContain('registry.execute(hit.command, {}');
    expect(text.split('registry.execute(').length - 1).toBe(1);
  });

  it.skipIf(!existsSync(CONTRACT))('the contract records the exception once and names only operatorPanel.press', () => {
    const text = readFileSync(CONTRACT, 'utf8').replace(/\r\n/g, '\n');
    const exceptions = text.match(/\*\*Exception [^*]*\*\*/g) ?? [];
    expect(exceptions).toEqual(['**Exception `operatorPanel.press`**']);
    expect(text).toContain('This is the only\n   exception');
  });
});
