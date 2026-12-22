// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2701 F4 — the add rule R-ADD (DESIGN.md "Add actions") as a gate.
 *
 *  1. The scanner (`scripts/lib/add-affordance-scan.mjs`) is pinned by two permanent
 *     fixtures: `bad.tsx` reports every construct, `good.tsx` is silent.
 *  2. WEB `src/` has no add outside `AddActionButton` that is not in the exception list.
 *  3. Every exception names an existing file and has a reason.
 *  4. The list only shrinks: no entry allows more than is found, and its total never
 *     exceeds the ceiling (lower the ceiling after converting a place).
 *  5. Its keys only shrink too: every entry is in the baseline frozen below and allows no
 *     more than there, so one exception cannot be swapped for another (P2 review fix 5).
 */

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkExceptionBaseline, compareWithExceptions, scanAddAffordances, scanTree } from '../scripts/lib/add-affordance-scan.mjs';
import EXCEPTIONS from './fixtures/add-affordance-exceptions.json';

const ROOT = resolve(__dirname, '..');
const fixture = (name: string) => readFileSync(resolve(ROOT, 'tests/fixtures/add-affordance', name), 'utf8');
/** The building block itself is the rule. */
const SKIP = ['src/core/hmi/rv-add-action-button.tsx'];
/**
 * The exception keys frozen when the list was written (plan-2701 P1). Only remove or lower
 * an entry here; a new key needs a plan, exactly like the JSON list.
 */
const BASELINE: Readonly<Record<string, number>> = {
  "src/core/hmi/ActivityBar.tsx|icon|Add": 1,
  "src/core/hmi/ActivityBar.tsx|text|New document": 1,
  "src/core/hmi/connect/AddInterfaceDialog.tsx|icon|Add": 2,
  "src/core/hmi/connect/BrowseWindow.tsx|text|Add to signals (": 1,
  "src/core/hmi/connect/BrowseWindow.tsx|icon|Add": 1,
  "src/core/hmi/ConnectionAddDialog.tsx|text|Add connection": 1,
  "src/core/hmi/IKTargetQuickEdit.tsx|text|+ before": 1,
  "src/core/hmi/IKTargetQuickEdit.tsx|text|+ after": 1,
  "src/core/hmi/json-editor/RvStructuredField.tsx|text|Add value": 1,
  "src/core/hmi/json-editor/RvStructuredField.tsx|icon|Add": 1,
  "src/core/hmi/rv-connections-section.tsx|icon|Add": 3,
  "src/core/hmi/script/ScriptEditorPanel.tsx|icon|Add": 1,
  "src/core/hmi/SignalEditDialog.tsx|icon|Add": 1,
  "src/core/hmi/tooltip/MetadataTooltipContent.tsx|text|Add to Cart": 1,
  "src/core/library/AddLibraryDialog.tsx|text|Add from URL": 1,
  "src/plugins/aas-link-plugin.tsx|text|Add to Cart": 1,
  "src/plugins/demo/robot-alarm/AlarmHistoryDialog.tsx|icon|Add": 1,
  "src/plugins/order-manager-plugin.tsx|icon|Add": 1,
  "src/plugins/variants/VariantFieldPopover.tsx|text|+ New variant": 1,
};

describe('add rule R-ADD (plan-2701)', () => {
  it('reports every bad construct: own icon button, borderless text, "+ ", default/alias icon, wrapper label, onClick element, nested label, list items', () => {
    const hits = scanAddAffordances(fixture('bad.tsx'), 'bad.tsx');
    expect(hits.map(h => `${h.kind}:${h.name}`).sort()).toEqual([
      'icon:Add', 'icon:Add', 'icon:Add',
      'text:+ New', 'text:Add bridge', 'text:Add entry', 'text:Add item', 'text:Add row', 'text:New project',
    ]);
  });

  it('stays silent for AddActionButton, menu entries and non-add buttons', () => {
    expect(scanAddAffordances(fixture('good.tsx'), 'good.tsx')).toEqual([]);
  });

  it('WEB src has no unexplained add, and the exception list is current', { timeout: 60_000 }, () => {
    const findings = scanTree(ROOT, 'src', { skip: SKIP });
    const { unexplained, stale, missingReason } = compareWithExceptions(findings, EXCEPTIONS.entries);
    expect(unexplained, 'Use AddActionButton (DESIGN.md "Add actions"): '
      + JSON.stringify(unexplained, null, 1)).toEqual([]);
    expect(stale, 'Converted? Lower the count or remove the entry, and lower the ceiling: '
      + JSON.stringify(stale, null, 1)).toEqual([]);
    expect(missingReason).toEqual([]);
  });

  it('every exception names an existing file', () => {
    const missing = EXCEPTIONS.entries.filter(e => !existsSync(resolve(ROOT, e.file)));
    expect(missing).toEqual([]);
  });

  it('the list only shrinks: its total equals the ceiling', () => {
    const total = EXCEPTIONS.entries.reduce((sum, e) => sum + e.count, 0);
    // Raising the ceiling needs a plan; after a conversion LOWER it to the new total.
    expect(total).toBe(EXCEPTIONS.ceiling);
    expect(EXCEPTIONS.ceiling).toBeLessThanOrEqual(22);
  });

  it('the keys only shrink: every exception is in the frozen baseline with no higher count', () => {
    expect(checkExceptionBaseline(EXCEPTIONS.entries, BASELINE)).toEqual([]);
  });

  it('an exception swapped for another of the same count is refused', () => {
    const [first, ...rest] = EXCEPTIONS.entries;
    const swapped = [...rest, { ...first, file: 'src/core/hmi/SomeNewPanel.tsx' }];
    // The old guard passed this: the total and the ceiling stay the same.
    expect(swapped.reduce((sum, e) => sum + e.count, 0)).toBe(EXCEPTIONS.ceiling);
    expect(checkExceptionBaseline(swapped, BASELINE)).toEqual([
      { key: `src/core/hmi/SomeNewPanel.tsx|${first.kind}|${first.name}`, problem: expect.stringContaining('not in the frozen baseline') },
    ]);
    const raised = [{ ...first, count: first.count + 1 }, ...rest];
    expect(checkExceptionBaseline(raised, BASELINE)).toEqual([
      { key: `${first.file}|${first.kind}|${first.name}`, problem: expect.stringContaining('above the frozen') },
    ]);
  });
});
