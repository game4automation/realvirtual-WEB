// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Pure IEC functions (plan-2292 Phase 1). Like plc-st-compiler.test.ts, these
// execute generated global JS in a trusted test context; production uses QuickJS.
import { describe, expect, it } from 'vitest';
import { compileSt, type CompiledProgram } from '@rv-private/plc/st-compiler';
import { buildAst } from '@rv-private/plc/st-compiler/st-ast';
import { stLexer } from '@rv-private/plc/st-compiler/st-lexer';
import { stParser } from '@rv-private/plc/st-compiler/st-parser';
import { typecheck } from '@rv-private/plc/st-compiler/st-typecheck';
import { ELEMENTARY_TYPES, INT_DESCRIPTORS, FUNCTION_SIGNATURES, type StTypeName } from '@rv-private/plc/st-compiler/st-types';
import { ST_FUNCTIONS, ST_FUNCTION_COMPLETIONS, ST_KEYWORDS, ST_MONARCH } from '@rv-private/plugins/plc/st-monarch';

interface PlcEnv {
  ext: Record<string, number | boolean | string>;
  mem: Record<string, number | boolean | string>;
  fb: Record<string, unknown>;
}
const P = (body: string, declarations = '') => `PROGRAM Main\n${declarations}\n${body}\nEND_PROGRAM`;
const expressionSource = (expr: string, type: FunctionCase['type']) => P(`result := ${expr};`, `VAR result : ${type}; END_VAR`);
function compileOk(source: string): CompiledProgram {
  const result = compileSt(source);
  expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  expect(result.program).toBeDefined();
  return result.program!;
}
function execute(program: CompiledProgram, des = false, env: PlcEnv = { ext: {}, mem: {}, fb: {} }) {
  const scan = new Function(`${des ? program.desJsSource : program.jsSource}\nreturn scan;`)() as (e: PlcEnv) => void;
  scan(env);
  return env;
}
function inferredType(source: string) {
  const lex = stLexer.tokenize(source);
  expect(lex.errors).toEqual([]);
  stParser.input = lex.tokens;
  const cst = stParser.program();
  expect(stParser.errors).toEqual([]);
  const ast = buildAst(cst);
  expect(typecheck(ast).diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const statement = ast.body[0];
  if (statement.kind !== 'assign') throw new Error('Expected assignment');
  return statement.expr.inferredType;
}
function errors(source: string) {
  const result = compileSt(source);
  expect(result.program).toBeUndefined();
  const diagnostics = result.diagnostics.filter(d => d.severity === 'error');
  expect(diagnostics.length).toBeGreaterThan(0);
  for (const d of diagnostics) {
    expect(d.line).toBeGreaterThan(0);
    expect(d.column).toBeGreaterThan(0);
  }
  return diagnostics.map(d => d.message).join('\n');
}

interface FunctionCase {
  name: string;
  params: string[];
  args: string[];
  type: StTypeName | 'STRING' | 'WSTRING';
  value: number | boolean | string;
}
const rows: FunctionCase[] = [
  { name: 'MOVE', params: ['IN'], args: ['INT#7'], type: 'INT', value: 7 },
  { name: 'MUL_TIME', params: ['IN1', 'IN2'], args: ['T#5ms', '1.5'], type: 'TIME', value: 7 },
  { name: 'DIV_TIME', params: ['IN1', 'IN2'], args: ['T#5ms', '2'], type: 'TIME', value: 2 },
  { name: 'SIN', params: ['IN'], args: ['0'], type: 'REAL', value: 0 },
  { name: 'COS', params: ['IN'], args: ['0'], type: 'REAL', value: 1 },
  { name: 'TAN', params: ['IN'], args: ['0'], type: 'REAL', value: 0 },
  { name: 'ASIN', params: ['IN'], args: ['1'], type: 'REAL', value: Math.PI / 2 },
  { name: 'ACOS', params: ['IN'], args: ['-1'], type: 'REAL', value: Math.PI },
  { name: 'ATAN', params: ['IN'], args: ['1'], type: 'REAL', value: Math.PI / 4 },
  { name: 'ATAN2', params: ['IN1', 'IN2'], args: ['1', '-1'], type: 'REAL', value: 3 * Math.PI / 4 },
  { name: 'SQRT', params: ['IN'], args: ['9'], type: 'REAL', value: 3 },
  { name: 'ABS', params: ['IN'], args: ['-7'], type: 'INT', value: 7 },
  { name: 'EXP', params: ['IN'], args: ['1'], type: 'REAL', value: Math.E },
  { name: 'LN', params: ['IN'], args: ['1'], type: 'REAL', value: 0 },
  { name: 'LOG', params: ['IN'], args: ['100'], type: 'REAL', value: 2 },
  { name: 'EXPT', params: ['IN1', 'IN2'], args: ['2', '3'], type: 'INT', value: 8 },
  { name: 'MIN', params: ['IN1', 'IN2', 'IN3'], args: ['7', '-2', '9'], type: 'INT', value: -2 },
  { name: 'MAX', params: ['IN1', 'IN2', 'IN3'], args: ['7', '-2', '9'], type: 'INT', value: 9 },
  { name: 'LIMIT', params: ['MN', 'IN', 'MX'], args: ['1', '12', '10'], type: 'INT', value: 10 },
  { name: 'SEL', params: ['G', 'IN0', 'IN1'], args: ['TRUE', '3', '9'], type: 'INT', value: 9 },
  { name: 'MUX', params: ['K', 'IN0', 'IN1', 'IN2'], args: ['1', '3', '9', '12'], type: 'INT', value: 9 },
  { name: 'TRUNC', params: ['IN'], args: ['-2.9'], type: 'DINT', value: -2 },
  { name: 'LEN', params: ['IN'], args: ["'Conveyor'"], type: 'INT', value: 8 },
  { name: 'LEFT', params: ['IN', 'L'], args: ["'Conveyor'", '3'], type: 'STRING', value: 'Con' },
  { name: 'RIGHT', params: ['IN', 'L'], args: ['"Förderband"', '4'], type: 'WSTRING', value: 'band' },
  // MID/DELETE/REPLACE take length before the 1-based start position.
  { name: 'MID', params: ['IN', 'L', 'P'], args: ["'Conveyor'", '3', '4'], type: 'STRING', value: 'vey' },
  { name: 'CONCAT', params: ['IN1', 'IN2', 'IN3'], args: ["'Line '", "'A'", "' ready'"], type: 'STRING', value: 'Line A ready' },
  // INSERT's P counts characters before insertion (P = 0 inserts at the start).
  { name: 'INSERT', params: ['IN1', 'IN2', 'P'], args: ["'Line ready'", "' A'", '4'], type: 'STRING', value: 'Line A ready' },
  { name: 'DELETE', params: ['IN', 'L', 'P'], args: ["'Line A ready'", '2', '5'], type: 'STRING', value: 'Line ready' },
  { name: 'REPLACE', params: ['IN1', 'IN2', 'L', 'P'], args: ['"Förderband A"', '"B2"', '1', '12'], type: 'WSTRING', value: 'Förderband B2' },
  { name: 'FIND', params: ['IN1', 'IN2'], args: ["'Line A ready'", "'ready'"], type: 'INT', value: 8 },
  { name: 'TO_STRING', params: ['IN'], args: ['DINT#42'], type: 'STRING', value: '42' },
  { name: 'STRING_TO_WSTRING', params: ['IN'], args: ["'Line A'"], type: 'WSTRING', value: 'Line A' },
  { name: 'WSTRING_TO_STRING', params: ['IN'], args: ['"Förderband"'], type: 'STRING', value: 'Förderband' },
];
// The numeric conversion matrix excludes parameterized strings, enums and handles.
type ValueType = Extract<StTypeName, 'BOOL' | 'REAL' | 'LREAL' | 'TIME' | keyof typeof INT_DESCRIPTORS>;
const types = [...ELEMENTARY_TYPES] as ValueType[];
const conversionInput: Record<ValueType, string> = {
  BOOL: 'TRUE', INT: '-2', DINT: 'INT_TO_DINT(-2)', REAL: '-2.5', LREAL: 'LREAL#-2.5', TIME: 'T#1500ms',
  SINT: 'SINT#2', USINT: 'USINT#2', UINT: 'UINT#2', UDINT: 'UDINT#2', LINT: 'LINT#2', ULINT: 'ULINT#2',
  BYTE: 'BYTE#2', WORD: 'WORD#2', DWORD: 'DWORD#2', LWORD: 'LWORD#2',
};
const numericValue: Record<ValueType, number> = { BOOL: 1, INT: -2, DINT: -2, REAL: -2.5, LREAL: -2.5, TIME: 1500,
  SINT: 2, USINT: 2, UINT: 2, UDINT: 2, LINT: 2, ULINT: 2, BYTE: 2, WORD: 2, DWORD: 2, LWORD: 2 };
for (const type of types) {
  const text = type === 'BOOL' ? 'TRUE' : String(numericValue[type]);
  rows.push({ name: `${type}_TO_STRING`, params: ['IN'], args: [conversionInput[type]], type: 'STRING', value: text });
  for (const kind of ['STRING', 'WSTRING'] as const) {
    const quote = kind === 'STRING' ? "'" : '"';
    rows.push({
      name: `${kind}_TO_${type}`, params: ['IN'], args: [`${quote}${text}${quote}`], type,
      value: type === 'BOOL' ? true : numericValue[type],
    });
  }
}
function convertedValue(source: ValueType, target: ValueType, input: number): number | boolean {
  if (target === 'BOOL') return input !== 0;
  const descriptor = INT_DESCRIPTORS[target as keyof typeof INT_DESCRIPTORS];
  let value = (source === 'REAL' || source === 'LREAL') && descriptor ? Math.sign(input) * Math.floor(Math.abs(input) + 0.5)
    : target === 'TIME' || descriptor ? Math.trunc(input) : input;
  if (descriptor && descriptor.bits <= 32) {
    const modulus = 2 ** descriptor.bits;
    value = ((value % modulus) + modulus) % modulus;
    if (descriptor.signed && value >= modulus / 2) value -= modulus;
  }
  return value;
}
for (const source of types) for (const target of types) {
  // Unsigned 64-bit negative conversion would exceed the safe-number implementation range.
  const positive = (target === 'ULINT' || target === 'LWORD') && numericValue[source] < 0;
  rows.push({
    name: `${source}_TO_${target}`, params: ['IN'], args: [positive ? conversionInput[source].replace('-', '') : conversionInput[source]], type: target,
    value: convertedValue(source, target, positive ? -numericValue[source] : numericValue[source]),
  });
}
const genericRows: FunctionCase[] = types.map(type => ({
  name: `TO_${type}`, params: ['IN'], args: [type === 'ULINT' || type === 'LWORD' ? 'LREAL#2.5' : 'LREAL#-2.5'], type,
  value: convertedValue('LREAL', type, type === 'ULINT' || type === 'LWORD' ? 2.5 : -2.5),
}));
const editorRows = [...rows, ...genericRows];

describe('IEC standard functions — specification rows', () => {
  it('covers every row, with an explicit eager evaluation and error policy', () => {
    expect(rows.map(row => row.name).sort()).toEqual(Object.keys(FUNCTION_SIGNATURES).sort());
    for (const spec of Object.values(FUNCTION_SIGNATURES)) {
      expect(spec.evaluation).toBe('eager');
      expect(spec.pure).toBe(true);
      expect(spec.error.length).toBeGreaterThan(0);
    }
  });

  for (const row of rows) {
    it(`${row.name}: result, inferred type, reordered formal call, arity/type diagnostics`, () => {
      const source = expressionSource(`${row.name}(${row.args.join(', ')})`, row.type);
      const program = compileOk(source);
      expect(inferredType(source)).toBe(row.type === 'STRING' || row.type === 'WSTRING' ? `${row.type}:65535` : row.type);
      for (const des of [false, true]) {
        const result = execute(program, des).mem.result;
        if (typeof row.value === 'number') expect(result).toBeCloseTo(row.value, 12);
        else expect(result).toBe(row.value);
      }
      const formal = row.args.map((arg, i) => `${row.params[i].toLowerCase()} := ${arg}`).reverse().join(', ');
      const named = compileOk(expressionSource(`${row.name.toLowerCase()}(${formal})`, row.type));
      const value = execute(named).mem.result;
      if (typeof row.value === 'number') expect(value).toBeCloseTo(row.value, 12);
      else expect(value).toBe(row.value);
      expect(errors(expressionSource(`${row.name}()`, row.type))).toContain('requires');
      const bad = [...row.args];
      if (row.name === 'MOVE' || row.name === 'TO_STRING') {
        expect(errors(expressionSource(`${row.name}(BOGUS := 1)`, row.type))).toContain('unknown parameter');
        return; // Every elementary input type is valid for MOVE and TO_STRING.
      }
      // Replace a constrained parameter, also for SEL/MUX's selector.
      bad[0] = row.name === 'BOOL_TO_BOOL' || row.name.startsWith('BOOL_TO_') || row.name === 'SEL' ? '1' : 'TRUE';
      if (['LEN', 'LEFT', 'RIGHT', 'MID', 'CONCAT', 'INSERT', 'DELETE', 'REPLACE', 'FIND'].includes(row.name)) {
        expect(errors(expressionSource(`${row.name}(${bad.join(', ')})`, row.type))).toContain('must be STRING or WSTRING');
        return;
      }
      expect(errors(expressionSource(`${row.name}(${bad.join(', ')})`, row.type))).toMatch(/numeric|expects|requires/);
    });
  }
});

describe('IEC functions — numeric typing and selection', () => {
  for (const row of genericRows) {
    it(`${row.name} resolves its source type for positional and named calls`, () => {
      for (const arg of [row.args[0], `IN := ${row.args[0]}`]) {
        const source = expressionSource(`${row.name}(${arg})`, row.type);
        expect(inferredType(source)).toBe(row.type);
        for (const des of [false, true]) expect(execute(compileOk(source), des).mem.result).toBe(row.value);
      }
      expect(errors(expressionSource(`${row.name}(IN := TRUE, EXTRA := FALSE)`, row.type))).toContain('requires');
    });
  }
  for (const row of [
    ['ABS(INT_TO_DINT(-3))', 'DINT', 3],
    ['ABS(-2.5)', 'REAL', 2.5],
    ['MIN(1, INT_TO_DINT(2))', 'DINT', 1],
    ['MAX(1, INT_TO_DINT(2), 2.5)', 'REAL', 2.5],
    ['LIMIT(1, INT_TO_DINT(2), 3.5)', 'REAL', 2],
    ['EXPT(2, INT_TO_DINT(3))', 'DINT', 8],
    ['EXPT(2, 0.5)', 'REAL', Math.SQRT2],
    ['SEL(FALSE, 2, 3.5)', 'REAL', 2],
    ['MUX(1, 2, INT_TO_DINT(3), 4.5)', 'REAL', 3],
    ['SEL(TRUE, FALSE, TRUE)', 'BOOL', true],
    ['SEL(FALSE, T#2s, T#3s)', 'TIME', 2000],
    ['MUX(0, TRUE, FALSE)', 'BOOL', true],
    ['MUX(1, T#2s, T#3s)', 'TIME', 3000],
  ] as const) {
    it(`${row[0]} infers ${row[1]}`, () => {
      const source = expressionSource(row[0], row[1]);
      expect(inferredType(source)).toBe(row[1]);
      const value = execute(compileOk(source)).mem.result;
      if (typeof row[2] === 'number') expect(value).toBeCloseTo(row[2], 12);
      else expect(value).toBe(row[2]);
    });
  }
  for (const expr of ['SIN(1)', 'TRUNC(2.1)', 'MAX(1, INT_TO_DINT(2))', 'MIN(1, 2.5)', 'SEL(TRUE, 1, 2.5)']) {
    it(`rejects narrowing the result of ${expr}`, () => {
      expect(errors(expressionSource(expr, 'INT'))).toContain('cannot assign');
    });
  }
  for (const expr of [
    'SIN(T#1s)', 'SEL(TRUE, TRUE, 2)', 'SEL(FALSE, T#1s, 2)',
    'MUX(TRUE, 1, 2)', 'MUX(INT_TO_DINT(0), 1, 2)', 'MUX(0, FALSE, T#1s)',
    'MIN(1)', 'MUX(0, 1)', 'SIN(1, 2)', 'MIN(IN1 := 1, IN3 := 2)',
    'SEL(G := TRUE, IN0 := 1, IN0 := 2)', 'SIN(BOGUS := 1)',
    'LIMIT(MN := 0, 1, MX := 2)', 'REAL_TO_INT(1)',
  ]) {
    it(`diagnoses ${expr}`, () => { errors(expressionSource(expr, 'REAL')); });
  }
});

describe('IEC functions — NaN, infinity and conversion boundaries', () => {
  it('keeps the new pure functions eager and reports TIME division by zero in both emitters', () => {
    for (const expr of ['MOVE(input)', 'TO_LREAL(input)', 'MUL_TIME(T#1ms, input)', 'DIV_TIME(T#1ms, input)']) {
      const type = expr.includes('_TIME') ? 'TIME' : 'REAL';
      const program = compileOk(P(`result := ${expr};`, `VAR result : ${type}; END_VAR VAR_EXTERNAL input : REAL; END_VAR`));
      for (const des of [false, true]) {
        let reads = 0;
        execute(program, des, { ext: { get input() { reads++; return 2; } }, mem: {}, fb: {} });
        expect(reads).toBe(1);
      }
    }
    const division = compileOk(expressionSource('DIV_TIME(T#1s, 0)', 'TIME'));
    for (const des of [false, true]) expect(() => execute(division, des)).toThrow('Division by zero');
    expect(errors(P('', 'VAR t : TIME := DIV_TIME(T#1s, 0); END_VAR'))).toContain('Division by zero');
  });
  for (const [expr, expected] of [
    ['SQRT(-1)', NaN], ['ASIN(2)', NaN], ['ACOS(-2)', NaN], ['LN(-1)', NaN], ['LOG(-1)', NaN],
    ['LN(0)', -Infinity], ['LOG(0)', -Infinity], ['EXP(1000)', Infinity], ['EXPT(0.0, -1)', Infinity],
    ['EXPT(-1.0, 0.5)', NaN], ['SIN(EXP(1000))', NaN], ['COS(EXP(1000))', NaN],
    ['TAN(EXP(1000))', NaN], ['ATAN(EXP(1000))', Math.PI / 2],
    ['ATAN2(SQRT(-1), 1)', NaN], ['ABS(SQRT(-1))', NaN],
    ['MIN(1, SQRT(-1))', NaN], ['MAX(1, SQRT(-1))', NaN], ['LIMIT(0, SQRT(-1), 1)', NaN],
    ['TRUNC(EXP(1000))', Infinity], ['TRUNC(SQRT(-1))', NaN],
    ['SEL(FALSE, 7.0, SQRT(-1))', 7], ['SEL(TRUE, SQRT(-1), 7.0)', 7],
    ['SEL(FALSE, SQRT(-1), 7.0)', NaN], ['MUX(1, SQRT(-1), 8.0)', 8],
    ['SEL(TRUE, 7.0, EXP(1000))', Infinity], ['MUX(1, 7.0, EXP(1000))', Infinity],
    ['MUX(-1, 1, 2)', NaN], ['MUX(2, 1, 2)', NaN],
    ['REAL_TO_INT(2.5)', 3], ['REAL_TO_INT(-2.5)', -3],
    ['REAL_TO_DINT(0.5)', 1], ['REAL_TO_DINT(-0.5)', -1],
    ['REAL_TO_INT(2.49)', 2], ['REAL_TO_INT(-2.49)', -2],
    ['REAL_TO_INT(0.49999999999999994)', 0], ['REAL_TO_INT(-0.49999999999999994)', -0],
    ['REAL_TO_DINT(2147483648.0)', 2147483648], ['DINT_TO_INT(DINT#40000)', 40000],
    ['TIME_TO_REAL(T#1500ms)', 1500], ['REAL_TO_TIME(1500.9)', 1500],
    ['TIME_TO_REAL(TIME_TO_TIME(T#1.5ms))', 1.5],
  ] as const) {
    it(`${expr} returns ${expected} without throwing`, () => {
      // Assign to REAL through an explicit conversion for TIME results.
      const typedExpr = expr.startsWith('REAL_TO_TIME') ? `TIME_TO_REAL(${expr})` : expr;
      const program = compileOk(expressionSource(typedExpr, 'REAL'));
      for (const des of [false, true]) {
        const value = execute(program, des).mem.result;
        if (Number.isNaN(expected)) expect(value).toBeNaN();
        else expect(value).toBe(expected);
      }
    });
  }
  for (const target of types) {
    for (const input of ['SQRT(-1)', 'EXP(1000)']) {
      it(`REAL_TO_${target}(${input}) preserves the documented non-finite policy`, () => {
        const value = execute(compileOk(expressionSource(`REAL_TO_${target}(${input})`, target))).mem.result;
        if (target === 'BOOL') expect(value).toBe(true);
        else if (input.startsWith('SQRT')) expect(value).toBeNaN();
        else expect(value).toBe(Infinity);
      });
    }
  }
  for (const source of types) {
    it(`${source}_TO_BOOL maps zero to FALSE`, () => {
      const zeros: Record<ValueType, string> = {
        BOOL: 'FALSE', INT: '0', DINT: 'INT_TO_DINT(0)', REAL: '0.0', LREAL: 'LREAL#0.0', TIME: 'T#0ms',
        SINT: 'SINT#0', USINT: 'USINT#0', UINT: 'UINT#0', UDINT: 'UDINT#0', LINT: 'LINT#0', ULINT: 'ULINT#0',
        BYTE: 'BYTE#0', WORD: 'WORD#0', DWORD: 'DWORD#0', LWORD: 'LWORD#0',
      };
      const zero = zeros[source];
      expect(execute(compileOk(expressionSource(`${source}_TO_BOOL(${zero})`, 'BOOL'))).mem.result).toBe(false);
    });
  }
  it('evaluates unselected inputs exactly once, in both emitters', () => {
    for (const expr of ['SEL(FALSE, 7.0, SQRT(bad))', 'MUX(0, 7.0, SQRT(bad))']) {
      const program = compileOk(P(`result := ${expr};`, 'VAR result : REAL; END_VAR VAR_EXTERNAL bad : REAL; END_VAR'));
      for (const des of [false, true]) {
        let reads = 0;
        const env: PlcEnv = { ext: { get bad() { reads++; return -1; } }, mem: {}, fb: {} };
        execute(program, des, env);
        expect(reads).toBe(1);
        expect(env.mem.result).toBe(7);
      }
    }
  });
  it('still reports existing arithmetic errors in unselected inputs', () => {
    const program = compileOk(expressionSource('SEL(FALSE, 1.0, 1.0 / 0.0)', 'REAL'));
    expect(() => execute(program)).toThrow('Division by zero');
  });
});

describe('IEC functions — constants, names, DES and editor', () => {
  it('folds pure calls in constants/start values using the same semantics', () => {
    const program = compileOk(P('result := k;', 'VAR CONSTANT k : DINT := TRUNC(SQRT(9)); END_VAR VAR result : DINT; start : INT := REAL_TO_INT(-2.5); END_VAR'));
    expect(execute(program).mem).toMatchObject({ result: 3, start: -3 });
    expect(errors(P('', 'VAR x : REAL := SQRT(-1); END_VAR'))).toContain('non-finite initializer');
  });
  for (const name of rows.map(row => row.name)) {
    it(`${name} remains a valid variable name`, () => {
      const program = compileOk(P(`${name} := 4; result := ${name};`, `VAR ${name} : INT; result : INT; END_VAR`));
      expect(execute(program).mem.result).toBe(4);
    });
  }
  it('disambiguates a variable, built-in function and named FB instance by context', () => {
    const program = compileOk(P('sin := sin(0); min(IN := TRUE, PT := T#1s);', 'VAR sin : REAL; min : TON; END_VAR'));
    const calls: unknown[] = [];
    const env: PlcEnv = { ext: {}, mem: {}, fb: { min: { call(inputs: unknown) { calls.push(inputs); } } } };
    execute(program, false, env);
    expect(env.mem.sin).toBe(0);
    expect(calls).toEqual([{ IN: true, PT: 1000 }]);
  });
  it('keeps pure input computations and elementary selectors free of false D findings', () => {
    const program = compileOk(P(
      'x := SIN(input); x := SEL(TRUE, x, input); x := MUX(1, x, input); flag := SEL(gate, flag, TRUE);',
      'VAR x : REAL; flag : BOOL; END_VAR VAR_EXTERNAL input : REAL; gate : BOOL; END_VAR',
    ));
    expect(program.desFindings).toEqual([]);
    expect(compileOk(P('x := SEL(FALSE, x, 2);', 'VAR x : INT; END_VAR')).desFindings).toEqual([]);
    expect(compileOk(P('x := MUX(0, x, 2);', 'VAR x : INT; END_VAR')).desFindings).toEqual([]);
  });
  it('retains real self-dependencies and eager timer reads in DES', () => {
    expect(compileOk(P('x := SIN(x);', 'VAR x : REAL; END_VAR')).desFindings.some(f => f.rule === 'D1')).toBe(true);
    expect(compileOk(P('x := SEL(FALSE, T#1s, timer.ET);', 'VAR x : TIME; timer : TON; END_VAR')).desFindings.map(f => f.rule)).toEqual(['D3']);
  });
  it('highlights every function only in call position', () => {
    const rule = ST_MONARCH.tokenizer.root.find(rule => rule[1] === 'predefined')!;
    const regex = new RegExp((rule[0] as RegExp).source, 'i');
    for (const row of editorRows) {
      expect(ST_FUNCTIONS).toContain(row.name);
      expect(ST_KEYWORDS).not.toContain(row.name);
      expect(regex.exec(`${row.name.toLowerCase()} (1)`)?.[0]).toBe(row.name.toLowerCase());
      expect(regex.test(`${row.name} := 1;`)).toBe(false);
      expect(regex.test(`${row.name}Value(1)`)).toBe(false);
    }
  });
  it('provides a compilable Monaco snippet for every standard function', () => {
    expect(ST_FUNCTION_COMPLETIONS.map(item => item.label).sort()).toEqual(editorRows.map(row => row.name).sort());
    for (const item of ST_FUNCTION_COMPLETIONS) {
      const row = editorRows.find(row => row.name === item.label)!;
      const expression = item.insertText.replace(/\$\{(\d+):[^}]+\}/g, (_, index: string) => row.args[Number(index) - 1]);
      compileOk(expressionSource(expression, row.type));
      expect(item.detail).toContain('pure, eager');
    }
  });
});
