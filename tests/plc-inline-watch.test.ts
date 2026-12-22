// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plc-inline-watch.test.ts — inline live-watch geometry + hover lookup
 * (plan-242 follow-up: signal observation IN the code).
 *
 * Pins the logic behind the CODESYS-style online view of the PLC editor
 * (@rv-private/plugins/plc/plc-inline-watch), plus rendered Monaco values:
 *  - scanFbDeclarations: FB instances in VAR blocks (VAR_EXTERNAL skipped),
 *  - formatPlcValue: BOOL / INT / REAL / TIME formatting contract,
 *  - computeInlineWatchSpecs: declaration line → ghost text mapping
 *    (externals, FB outputs, multi-declaration lines, missing values),
 *  - inlineWatchSpecsEqual: change detection that gates decoration updates,
 *  - lookupWatchIdentifier: hover info incl. @signal pragma binding and the
 *    FULL signal info from the combined signal catalog (direction, PLC type,
 *    model/CONNECT source, address, tag comment) — catalog passed as a plain
 *    array, matching the panel's cached-provider contract.
 */

import { describe, it, expect } from 'vitest';
import {
  GHOST_ARROW,
  computeInlineWatchSpecs,
  cacheEditorWatchMeta,
  resolveEditorWatchMeta,
  formatPlcValue,
  inlineWatchSpecsEqual,
  lookupWatchIdentifier,
  scanFbDeclarations,
  scanVarDeclarations,
  type InlineWatchSpec,
} from '@rv-private/plugins/plc/plc-inline-watch';
import type { PlcCatalogSignal } from '@rv-private/plugins/plc/plc-signal-catalog';

const CODE = `PROGRAM Main
VAR_EXTERNAL
  SensorInFeed : BOOL;
  Speed : REAL;
  Target : INT;
  MotorOn : BOOL; (* @signal: MC02.07/Motor On *)
END_VAR
VAR
  tDelay : TON;
  count : INT;
END_VAR
  tDelay(IN := SensorInFeed, PT := T#2s);
END_PROGRAM
`;

function watchOf(entries: Record<string, boolean | number>): Map<string, boolean | number> {
  return new Map(Object.entries(entries));
}

// ─── FB declaration scan (VAR blocks) ───────────────────────────────────────

describe('scanFbDeclarations', () => {
  it('keeps every name in a shared scalar or FB declaration', () => {
    const code = 'PROGRAM Main\nVAR a, b : INT := 3; first, second : TON; END_VAR\nEND_PROGRAM';
    expect(scanVarDeclarations(code)).toEqual([
      { name: 'a', typeName: 'INT', line: 2 }, { name: 'b', typeName: 'INT', line: 2 },
    ]);
    expect(scanFbDeclarations(code).map(decl => decl.name)).toEqual(['first', 'second']);
    expect(computeInlineWatchSpecs(code, watchOf({ a: 3, b: 4 }))).toEqual([
      { lineNumber: 2, text: `${GHOST_ARROW}a=3  b=4` },
    ]);
    expect(lookupWatchIdentifier(code, watchOf({ a: 3, b: 4 }), 'a')).toMatchObject({ stType: 'INT', valueText: '3' });
    expect(lookupWatchIdentifier(code, watchOf({ a: 3, b: 4 }), 'b')).toMatchObject({ stType: 'INT', valueText: '4' });
  });
  it('finds standard-FB instances in VAR blocks with their line numbers', () => {
    const decls = scanFbDeclarations(CODE);
    expect(decls).toEqual([{ name: 'tDelay', fbType: 'TON', line: 9 }]);
  });

  it('ignores VAR_EXTERNAL declarations and non-FB VAR declarations', () => {
    const decls = scanFbDeclarations(CODE);
    expect(decls.some((d) => d.name === 'SensorInFeed')).toBe(false);
    expect(decls.some((d) => d.name === 'count')).toBe(false);
  });

  it('handles single-line blocks and case-insensitive FB types', () => {
    const decls = scanFbDeclarations('PROGRAM P\nVAR edge : r_trig; END_VAR\nEND_PROGRAM');
    expect(decls).toEqual([{ name: 'edge', fbType: 'R_TRIG', line: 2 }]);
  });
});

// ─── Value formatting ───────────────────────────────────────────────────────

describe('formatPlcValue', () => {
  it('formats BOOL as TRUE / FALSE', () => {
    expect(formatPlcValue(true, 'BOOL')).toBe('TRUE');
    expect(formatPlcValue(false, 'BOOL')).toBe('FALSE');
  });

  it('formats INT / DINT as integers', () => {
    expect(formatPlcValue(42, 'INT')).toBe('42');
    expect(formatPlcValue(42.9, 'DINT')).toBe('42');
  });

  it('formats REAL with at most 3 decimals, trailing zeros trimmed', () => {
    expect(formatPlcValue(1.23456, 'REAL')).toBe('1.235');
    expect(formatPlcValue(2, 'REAL')).toBe('2');
    expect(formatPlcValue(0.5, 'REAL')).toBe('0.5');
  });

  it('formats TIME (ms) as seconds with one decimal', () => {
    expect(formatPlcValue(1400, 'TIME')).toBe('1.4s');
    expect(formatPlcValue(2000, 'TIME')).toBe('2s');
    expect(formatPlcValue(0, 'TIME')).toBe('0s');
  });
});

// ─── Line → ghost-text mapping ──────────────────────────────────────────────

describe('computeInlineWatchSpecs', () => {
  it('maps VAR_EXTERNAL declaration lines to their formatted live value', () => {
    const specs = computeInlineWatchSpecs(CODE, watchOf({
      SensorInFeed: true, Speed: 1.23456, Target: 42, MotorOn: false,
    }));
    expect(specs).toEqual([
      { lineNumber: 3, text: `${GHOST_ARROW}TRUE` },
      { lineNumber: 4, text: `${GHOST_ARROW}1.235` },
      { lineNumber: 5, text: `${GHOST_ARROW}42` },
      { lineNumber: 6, text: `${GHOST_ARROW}FALSE` },
    ]);
  });

  it('maps FB instance lines to their outputs (signature order, TIME as seconds)', () => {
    const specs = computeInlineWatchSpecs(CODE, watchOf({
      'tDelay.Q': true, 'tDelay.ET': 1400,
    }));
    expect(specs).toEqual([
      { lineNumber: 9, text: `${GHOST_ARROW}Q=TRUE ET=1.4s` },
    ]);
  });

  it('skips identifiers absent from the snapshot and yields nothing for an empty watch', () => {
    expect(computeInlineWatchSpecs(CODE, watchOf({ SensorInFeed: true }))).toEqual([
      { lineNumber: 3, text: `${GHOST_ARROW}TRUE` },
    ]);
    expect(computeInlineWatchSpecs(CODE, new Map())).toEqual([]);
  });

  it('labels values when a line carries several declarations', () => {
    const code = 'PROGRAM P\nVAR_EXTERNAL A : BOOL; B : BOOL; END_VAR\nEND_PROGRAM';
    const specs = computeInlineWatchSpecs(code, watchOf({ A: true, B: false }));
    expect(specs).toEqual([
      { lineNumber: 2, text: `${GHOST_ARROW}A=TRUE  B=FALSE` },
    ]);
  });
});

describe('inlineWatchSpecsEqual (change detection)', () => {
  const a: InlineWatchSpec[] = [{ lineNumber: 3, text: ' x' }, { lineNumber: 9, text: ' y' }];

  it('is true for identical renderings (and for the same reference)', () => {
    expect(inlineWatchSpecsEqual(a, [{ lineNumber: 3, text: ' x' }, { lineNumber: 9, text: ' y' }])).toBe(true);
    expect(inlineWatchSpecsEqual(a, a)).toBe(true);
  });

  it('is false when a value text, a line or the count changed', () => {
    expect(inlineWatchSpecsEqual(a, [{ lineNumber: 3, text: ' x' }, { lineNumber: 9, text: ' z' }])).toBe(false);
    expect(inlineWatchSpecsEqual(a, [{ lineNumber: 4, text: ' x' }, { lineNumber: 9, text: ' y' }])).toBe(false);
    expect(inlineWatchSpecsEqual(a, [{ lineNumber: 3, text: ' x' }])).toBe(false);
  });
});

// ─── Hover lookup ───────────────────────────────────────────────────────────

describe('lookupWatchIdentifier', () => {
  it('resolves a declared external to type + formatted value', () => {
    const info = lookupWatchIdentifier(CODE, watchOf({ Speed: 1.23456 }), 'Speed');
    expect(info).toEqual({
      identifier: 'Speed', kind: 'external', stType: 'REAL', valueText: '1.235',
    });
  });

  it('matches case-insensitively (IEC identifiers) and keeps the declared casing', () => {
    const info = lookupWatchIdentifier(CODE, watchOf({ SensorInFeed: true }), 'sensorinfeed');
    expect(info?.identifier).toBe('SensorInFeed');
    expect(info?.valueText).toBe('TRUE');
  });

  it('includes the real store name for @signal-pragma externals', () => {
    const info = lookupWatchIdentifier(CODE, watchOf({ MotorOn: false }), 'MotorOn');
    expect(info?.signalName).toBe('MC02.07/Motor On');
    expect(info?.valueText).toBe('FALSE');
  });

  it('omits valueText before the first scan but still reports the declaration', () => {
    const info = lookupWatchIdentifier(CODE, new Map(), 'Target');
    expect(info).toEqual({ identifier: 'Target', kind: 'external', stType: 'INT' });
  });

  it('resolves an FB instance to its type and output values', () => {
    const info = lookupWatchIdentifier(CODE, watchOf({ 'tDelay.Q': true, 'tDelay.ET': 500 }), 'tDelay');
    expect(info).toEqual({
      identifier: 'tDelay', kind: 'fb', stType: 'TON', valueText: 'Q=TRUE ET=0.5s',
    });
  });

  it('resolves a plain VAR; null for anything undeclared', () => {
    expect(lookupWatchIdentifier(CODE, new Map(), 'count')).toMatchObject({ identifier: 'count', kind: 'var' });
    expect(lookupWatchIdentifier(CODE, new Map(), 'nonexistent')).toBeNull();
  });
});

// ─── Hover — full signal info from the catalog ──────────────────────────────

const CATALOG: PlcCatalogSignal[] = [
  {
    name: 'MC02.07/Motor On',
    plcType: 'PLCOutputBool',
    address: '%Q0.3',
    comment: 'Main motor contactor',
    source: 'connect',
  },
  { name: 'SensorInFeed', plcType: 'PLCInputBool', source: 'model' },
];

describe('lookupWatchIdentifier — catalog enrichment (full signal info)', () => {
  it('adds direction, PLC type, CONNECT source, address and comment for pragma-bound externals', () => {
    const info = lookupWatchIdentifier(CODE, watchOf({ MotorOn: false }), 'MotorOn', CATALOG);
    expect(info).toEqual({
      identifier: 'MotorOn',
      kind: 'external',
      stType: 'BOOL',
      signalName: 'MC02.07/Motor On',
      direction: 'output',
      plcType: 'PLCOutputBool',
      source: 'connect',
      address: '%Q0.3',
      comment: 'Main motor contactor',
      valueText: 'FALSE',
    });
  });

  it('matches plain identifiers against the catalog and keeps static info without a watch value', () => {
    // Empty watch = stopped PLC — the static signal info still resolves.
    const info = lookupWatchIdentifier(CODE, new Map(), 'SensorInFeed', CATALOG);
    expect(info).toEqual({
      identifier: 'SensorInFeed',
      kind: 'external',
      stType: 'BOOL',
      direction: 'input',
      plcType: 'PLCInputBool',
      source: 'model',
    });
  });

  it('leaves the hover unchanged when the signal is not in the catalog', () => {
    const info = lookupWatchIdentifier(CODE, watchOf({ Target: 42 }), 'Target', CATALOG);
    expect(info).toEqual({ identifier: 'Target', kind: 'external', stType: 'INT', valueText: '42' });
  });

  it('does not enrich FB instances', () => {
    const info = lookupWatchIdentifier(CODE, watchOf({ 'tDelay.Q': true }), 'tDelay', CATALOG);
    expect(info).toEqual({ identifier: 'tDelay', kind: 'fb', stType: 'TON', valueText: 'Q=TRUE' });
  });
});


describe('Phase 1 initialized declarations and constants', () => {
  const code = `PROGRAM Main
VAR_EXTERNAL
  Sensor : BOOL;
END_VAR
VAR
  x : INT := 5;
  tDelay : TON := (PT := T#2s);
END_VAR
VAR CONSTANT
  K : INT := 4 * 2;
  Duration : TIME := T#2s;
END_VAR
END_PROGRAM`;

  it('keeps scalar and FB ghost values and hover live after initialization', () => {
    const watch = watchOf({ Sensor: true, x: 9, 'tDelay.Q': false, 'tDelay.ET': 500 });
    expect(computeInlineWatchSpecs(code, watch)).toEqual([
      { lineNumber: 3, text: GHOST_ARROW + 'TRUE' },
      { lineNumber: 6, text: GHOST_ARROW + '9' },
      { lineNumber: 7, text: GHOST_ARROW + 'Q=FALSE ET=0.5s' },
      { lineNumber: 10, text: GHOST_ARROW + '4 * 2' },
      { lineNumber: 11, text: GHOST_ARROW + 'T#2s' },
    ]);
    expect(lookupWatchIdentifier(code, watch, 'X')).toMatchObject({ kind: 'var', stType: 'INT', valueText: '9' });
    expect(lookupWatchIdentifier(code, watch, 'tDelay')).toMatchObject({ kind: 'fb', stType: 'TON', valueText: 'Q=FALSE ET=0.5s' });
  });

  it('shows constant source text with an empty watch and ignores runtime entries', () => {
    const expected = [
      { lineNumber: 10, text: GHOST_ARROW + '4 * 2' },
      { lineNumber: 11, text: GHOST_ARROW + 'T#2s' },
    ];
    expect(computeInlineWatchSpecs(code, new Map())).toEqual(expected);
    expect(computeInlineWatchSpecs(code, watchOf({ K: 999 }))).toEqual(expected);
    expect(lookupWatchIdentifier(code, new Map(), 'k')).toMatchObject({ valueText: '4 * 2' });
  });
});


describe('AST metadata inline rendering', () => {
  it('reuses library-aware marker artifacts for enum and FB watch/hover after text edits', async () => {
    const { compileSt } = await import('@rv-private/plc/st-compiler');
    const libraries = [{ id: 'types', source: 'TYPE E_State : (Idle, Run); END_TYPE\n'
      + 'FUNCTION_BLOCK Holder VAR_OUTPUT state : E_State; END_VAR state := E_State.Run; END_FUNCTION_BLOCK' }];
    const original = 'PROGRAM Main\nVAR\nstate : E_State;\nholder : Holder;\nEND_VAR\nEND_PROGRAM';
    const edited = '\n' + original;
    const documentA = {}, documentB = {}, runtime = {};
    const meta = compileSt(edited, { libraries }).program!;
    expect(meta).toBeDefined();
    // The marker callback supplies its own artifact, including the Library closure.
    cacheEditorWatchMeta(documentA, edited, runtime, 1, meta);
    const resolved = resolveEditorWatchMeta(documentA, edited, runtime, 1);
    expect(resolved).toBe(meta);
    const watch = watchOf({ state: 1, 'holder.state': 1 });
    expect(computeInlineWatchSpecs(edited, watch, resolved)).toEqual([
      { lineNumber: 4, text: GHOST_ARROW + 'E_State.Run' },
      { lineNumber: 5, text: GHOST_ARROW + 'state=E_State.Run' },
    ]);
    expect(lookupWatchIdentifier(edited, watch, 'state', undefined, resolved)).toMatchObject({ stType: 'ENUM:E_State', valueText: 'E_State.Run' });
    expect(lookupWatchIdentifier(edited, watch, 'holder', undefined, resolved)).toMatchObject({ kind: 'fb', valueText: 'state=E_State.Run' });
    expect(resolveEditorWatchMeta(documentA, original, runtime, 1)).toBeNull();
    expect(resolveEditorWatchMeta(documentB, edited, runtime, 1)).toBeNull();
    expect(resolveEditorWatchMeta(documentA, edited, runtime, 2)).toBeNull();
    expect(resolveEditorWatchMeta(documentA, edited, {}, 1)).toBeNull();
    const revised = compileSt(edited, { libraries: [{ id: 'types', source: libraries[0].source.replace('Idle, Run', 'Idle, Active')
      .replaceAll('E_State.Run', 'E_State.Active') }] }).program!;
    cacheEditorWatchMeta(documentA, edited, runtime, 2, revised);
    expect(lookupWatchIdentifier(edited, watch, 'state', undefined, resolveEditorWatchMeta(documentA, edited, runtime, 2)))
      .toMatchObject({ valueText: 'E_State.Active' });
    cacheEditorWatchMeta(documentA, edited, runtime, 3, null);
    expect(resolveEditorWatchMeta(documentA, edited, runtime, 3)).toBeNull();
  });
  it('renders WORD and both USINT names even across comments and line breaks', async () => {
    const { compileSt } = await import('@rv-private/plc/st-compiler');
    const { loadMonaco } = await import('@rv-private/plugins/plc/monaco-loader');
    const { inlineWatchDecorations, INLINE_WATCH_CLASS } = await import('@rv-private/plugins/plc/plc-inline-watch');
    const source = 'TYPE E_State : (Idle, Run); END_TYPE\nPROGRAM Main\nVAR\nw (* status *) : WORD;\na, b : USINT;\nstate : E_State;\nEND_VAR\nEND_PROGRAM';
    expect(scanVarDeclarations(source).map(d => d.name)).not.toContain('w');
    const meta = compileSt(source).program!;
    expect(meta.declarations.map(d => d.name)).toEqual(['w', 'a', 'b', 'state']);
    const watch = watchOf({ w: 165, a: 7, b: 255, state: 1 });
    const monaco = await loadMonaco();
    const host = document.createElement('div');
    host.style.cssText = 'width:800px;height:250px';
    document.body.appendChild(host);
    const editor = monaco.editor.create(host, { value: source, language: 'st', minimap: { enabled: false } });
    try {
      editor.createDecorationsCollection(inlineWatchDecorations(computeInlineWatchSpecs(source, watch, meta), editor.getModel()!, monaco.Range));
      editor.render(true);
      const rendered = () => [...host.querySelectorAll('.' + INLINE_WATCH_CLASS)].map(el => el.textContent!.replace(/\u00a0/g, ' ')).join(' ');
      await expect.poll(rendered).toContain('16#00A5');
      expect(rendered()).toContain('a=7  b=255');
      expect(rendered()).toContain('E_State.Run');
      expect(lookupWatchIdentifier(source, watch, 'state', undefined, meta)).toMatchObject({ stType: 'ENUM:E_State', valueText: 'E_State.Run' });
      expect(lookupWatchIdentifier(source, watch, 'w', undefined, meta)).toMatchObject({ valueText: '16#00A5', valueTooltip: '2#0000_0000_1010_0101' });
    } finally { editor.dispose(); host.remove(); }
  });
});
