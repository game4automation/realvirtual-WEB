// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Plan-2292: typed front end and user POU execution through the real runner.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileLibrary, compileSt, FB_SIGNATURES, type CompileOptions, type CompileResult } from '@rv-private/plc/st-compiler';
import { buildAst } from '@rv-private/plc/st-compiler/st-ast';
import { generateProgram } from '@rv-private/plc/st-compiler/st-codegen';
import { checkDesSuitability } from '@rv-private/plc/st-compiler/st-des-check';
import { stLexer } from '@rv-private/plc/st-compiler/st-lexer';
import { stParser } from '@rv-private/plc/st-compiler/st-parser';
import { typecheck } from '@rv-private/plc/st-compiler/st-typecheck';
import { RVPlcRunner, SYS_FIRST_SCAN } from '@rv-private/plc/rv-plc-runner';
import { SignalStore } from '../src/core/engine/rv-signal-store';

const P = (body = '', declarations = '') => `PROGRAM Main\n${declarations}\n${body}\nEND_PROGRAM`;
function checked(result: CompileResult) {
  expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  expect(result.frontEnd).toBeDefined();
  return result.frontEnd!;
}
const ok = (source: string, options?: CompileOptions) => checked(compileSt(source, options));
function errors(source: string, options?: CompileOptions) {
  const result = compileSt(source, options);
  expect(result.program).toBeUndefined();
  const diagnostics = result.diagnostics.filter(d => d.severity === 'error');
  expect(diagnostics.length).toBeGreaterThan(0);
  for (const d of diagnostics) {
    expect(d.line).toBeGreaterThan(0);
    expect(d.column).toBeGreaterThan(0);
  }
  return diagnostics.map(d => d.message).join('\n');
}

const ADD = `FUNCTION AddOffset : INT
VAR_INPUT value : INT; END_VAR
VAR CONSTANT offset : INT := 2; END_VAR
VAR temp : INT; END_VAR
temp := value + offset;
AddOffset := temp;
RETURN;
END_FUNCTION`;

const CELL = `FUNCTION_BLOCK Cell
VAR_INPUT Enable : BOOL := TRUE; END_VAR
VAR_OUTPUT Q : BOOL; END_VAR
VAR elapsed : TIME; timer : TON := (PT := T#2s); END_VAR
timer(IN := Enable, ET => elapsed);
Q := timer.Q;
END_FUNCTION_BLOCK`;

describe('user POU declarations and calls', () => {
  it('types FUNCTION locals, constants, result assignment, RETURN and both argument forms', () => {
    const unit = ok(`${ADD}\n${P('a := AddOffset(3); b := addoffset(VALUE := a);', 'VAR a : INT; b : INT; END_VAR')}`);
    expect([...unit.pous.keys()]).toEqual(['program::ADDOFFSET', 'MAIN']);
    const fn = unit.pous.get('program::ADDOFFSET')!;
    expect(fn.signature.inputs).toEqual({ value: 'INT' });
    expect(fn.signature.result).toBe('INT');
    expect(fn.symbols.lookup('offset')!.constValue).toBe(2);
    expect(fn.symbols.lookup('AddOffset')!.written).toBe(true);
    expect(unit.callGraph.get('MAIN')).toEqual(['program::ADDOFFSET']);
    const stmt = unit.pous.get('MAIN')!.ast.body[1];
    expect(stmt.kind).toBe('assign');
    if (stmt.kind === 'assign') expect(stmt.expr.inferredType).toBe('INT');
  });

  it('collects forward declarations and several PROGRAM scopes in source order', () => {
    const unit = ok(`${P('x := AddOffset(1);', 'VAR x : INT; END_VAR')}\n${ADD}\nPROGRAM Other VAR x : BOOL; END_VAR x := TRUE; END_PROGRAM`);
    expect([...unit.pous.keys()]).toEqual(['MAIN', 'program::ADDOFFSET', 'OTHER']);
    expect(unit.pous.get('MAIN')!.symbols.lookup('x')!.typeName).toBe('INT');
    expect(unit.pous.get('OTHER')!.symbols.lookup('x')!.typeName).toBe('BOOL');
  });

  it('accepts named FB inputs/outputs, member access, nested user and standard FBs', () => {
    const wrapper = `FUNCTION_BLOCK Wrapper VAR child : Cell; END_VAR child(Enable := TRUE); END_FUNCTION_BLOCK`;
    const unit = ok(`${CELL}\n${wrapper}\n${P('w(); c(Enable := FALSE, Q => result); c(); result := c.q;', 'VAR w : Wrapper; c : Cell; result : BOOL; END_VAR')}`);
    expect(unit.pous.get('program::CELL')!.fbInstances).toEqual([{ name: 'timer', fbType: 'TON' }]);
    expect(unit.pous.get('program::WRAPPER')!.fbInstances).toEqual([{ name: 'child', fbType: 'program::CELL' }]);
    expect(unit.pous.get('program::CELL')!.signature.retainedInputs).toBe(true);
    expect(unit.pous.get('program::CELL')!.symbols.lookup('Enable')!.init).toBe(true);
    expect(unit.callGraph.get('program::WRAPPER')).toEqual(['program::CELL']);
  });

  it('emits runnable user POUs with real DES body analysis', () => {
    const result = compileSt(`${ADD}\n${P('x := AddOffset(1);', 'VAR x : INT; END_VAR')}`);
    checked(result);
    expect(result.program).toBeDefined();
    expect(result.diagnostics).toEqual([]);
    expect(result.program!.desFindings).toEqual([]);
  });

  it('keeps keyword prefixes as identifiers', () => {
    ok('FUNCTION FunctionValue : INT VAR_INPUT Var_InputValue : INT; END_VAR FunctionValue := Var_InputValue; END_FUNCTION');
  });

  it.each([
    ['x := AddOffset();', /requires 1 arguments/],
    ['x := AddOffset(1, 2);', /requires 1 arguments/],
    ['x := AddOffset(TRUE);', /expects INT, got BOOL/],
    ['x := AddOffset(other := 1);', /unknown parameter/],
    ['x := AddOffset(value := 1, value := 2);', /duplicate parameter/],
    ['x := AddOffset(value := 1, 2);', /all positional or all formal/],
  ])('diagnoses FUNCTION call %s', (body, message) => {
    expect(errors(`${ADD}\n${P(body, 'VAR x : INT; END_VAR')}`)).toMatch(message);
  });

  it('checks FB parameter types, directions, names and duplicates', () => {
    const source = `${CELL}\n${P('c(Enable := 1, Enable := TRUE, missing := 2, Q => x);', 'VAR c : Cell; x : INT; END_VAR')}`;
    const message = errors(source);
    expect(message).toMatch(/expects BOOL, got INT/);
    expect(message).toMatch(/duplicate parameter/);
    expect(message).toMatch(/unknown parameter/);
    expect(message).toMatch(/cannot assign BOOL output/);
    expect(errors(`${CELL}\n${P('c(TRUE);', 'VAR c : Cell; END_VAR')}`)).toMatch(/Expecting/);
    expect(errors(`${CELL}\n${P('c(Q := TRUE);', 'VAR c : Cell; END_VAR')}`)).toMatch(/unknown parameter 'Q'/);
  });

  it('does not expose variables or constants from another POU', () => {
    expect(errors(`${ADD}\n${P('x := offset;', 'VAR x : INT; END_VAR')}`)).toMatch(/unknown variable 'offset'/);
    expect(errors(`FUNCTION Hidden : BOOL Hidden := signal; END_FUNCTION\n${P('', 'VAR_EXTERNAL signal : BOOL; END_VAR')}`)).toMatch(/unknown variable 'signal'/);
    expect(errors('FUNCTION_BLOCK A VAR state : INT; END_VAR END_FUNCTION_BLOCK FUNCTION_BLOCK B state := 1; END_FUNCTION_BLOCK')).toMatch(/unknown variable 'state'/);
  });

  it.each([
    ['FUNCTION Bad : INT VAR_EXTERNAL x : INT; END_VAR Bad := x; END_FUNCTION', /VAR_EXTERNAL is only allowed in a PROGRAM/],
    ['FUNCTION Bad : INT VAR_OUTPUT x : INT; END_VAR Bad := 1; END_FUNCTION', /VAR_OUTPUT is not allowed/],
    ['FUNCTION Bad : INT VAR_IN_OUT x : INT; END_VAR Bad := x; END_FUNCTION', /VAR_IN_OUT is not allowed/],
    [P('', 'VAR_INPUT x : INT; END_VAR'), /VAR_INPUT is not allowed/],
    ['FUNCTION Bad : Unknown Bad := 1; END_FUNCTION', /FUNCTION result must have an elementary type/],
    ['FUNCTION Bad : INT VAR t : TON; END_VAR Bad := 1; END_FUNCTION', /FUNCTIONs may not instantiate/],
    [`${CELL} FUNCTION Bad : INT VAR c : Cell; END_VAR Bad := 1; END_FUNCTION`, /FUNCTIONs may not instantiate/],
  ])('rejects invalid POU declarations: %s', (source, message) => expect(errors(source)).toMatch(message));

  it.each([
    ['FUNCTION Again : INT Again := Again(); END_FUNCTION', 'Again -> Again'],
    ['FUNCTION First : INT First := Second(); END_FUNCTION FUNCTION Second : INT Second := First(); END_FUNCTION', 'First -> Second -> First'],
    ['FUNCTION_BLOCK Loop VAR self : Loop; END_VAR END_FUNCTION_BLOCK', 'Loop -> Loop'],
    ['FUNCTION_BLOCK First VAR second : Second; END_VAR END_FUNCTION_BLOCK FUNCTION_BLOCK Second VAR first : First; END_VAR END_FUNCTION_BLOCK', 'First -> Second -> First'],
  ])('rejects recursive calls or instantiation with a readable chain', (source, chain) => {
    expect(errors(source)).toContain(`recursive POU cycle: ${chain}`);
  });

  it('uses the host signature motion capability to forbid nesting only', () => {
    Reflect.set(FB_SIGNATURES, 'TEST_MOTION', { inputs: {}, outputs: {}, motion: true });
    try {
      expect(compileSt(P('m();', 'VAR m : TEST_MOTION; END_VAR')).diagnostics).toEqual([]);
      expect(errors('FUNCTION_BLOCK Wrapper VAR m : TEST_MOTION; END_VAR END_FUNCTION_BLOCK')).toMatch(/only allowed at PROGRAM level/);
      ok(CELL);
    } finally {
      Reflect.deleteProperty(FB_SIGNATURES, 'TEST_MOTION');
    }
  });
});

const runtimeRunners: RVPlcRunner[] = [];
afterEach(() => {
  for (const runner of runtimeRunners) runner.dispose();
  runtimeRunners.length = 0;
  vi.restoreAllMocks();
});

async function running(source: string, options: CompileOptions = {}, store = new SignalStore()) {
  const result = compileSt(source, options);
  checked(result);
  expect(result.program).toBeDefined();
  const runner = new RVPlcRunner(store);
  runtimeRunners.push(runner);
  const diagnostics = await runner.deploy(source, options);
  expect(diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  expect(runner.state).toBe('stopped');
  await runner.run();
  expect(runner.state).toBe('running');
  return { runner, store, program: result.program! };
}

function scan(runner: RVPlcRunner, dt = 0.01) {
  runner.tick(dt);
  expect(runner.lastError).toBeNull();
  expect(runner.state).toBe('running');
}

const ACCUMULATOR = `FUNCTION_BLOCK Accumulator
VAR_INPUT Step : INT := 2; END_VAR
VAR_OUTPUT Q : INT := 10; END_VAR
Q := Q + Step;
END_FUNCTION_BLOCK`;

describe('user POU runtime (real QuickJS runner and SignalStore)', () => {
  it('evaluates FUNCTION expressions, named calls, fresh locals, nested functions and RETURN', async () => {
    const fresh = `FUNCTION Fresh : INT
VAR_INPUT value : INT; END_VAR
VAR local : INT := 4; END_VAR
local := local + value;
IF value < 0 THEN Fresh := ABS(local); RETURN; END_IF;
Fresh := AddOffset(local);
END_FUNCTION`;
    const { runner, store } = await running(`${fresh}\n${ADD}\n${P(
      'total := Fresh(1) + Fresh(VALUE := 2); early := Fresh(-7);',
      'VAR_EXTERNAL total : INT; early : INT; END_VAR')}`);
    for (let i = 0; i < 2; i++) {
      scan(runner);
      expect(store.getInt('total')).toBe(15);
      expect(store.getInt('early')).toBe(3);
    }
  });

  it('retains FB state and omitted inputs, reads inst.Q, and restores start values on COLD reset', async () => {
    const { runner, store } = await running(`${ACCUMULATOR}\n${P(
      'before := cell.q; IF RV_FirstScan THEN cell(sTeP := 3, Q => wired); ELSE cell(Q => wired); END_IF; result := cell.Q;',
      'VAR cell : Accumulator := (Step := 4); END_VAR VAR_EXTERNAL result : INT; before : INT; wired : INT; RV_FirstScan : BOOL; END_VAR')}`);
    scan(runner);
    expect(store.getInt('before')).toBe(10);
    expect(store.getInt('result')).toBe(13);
    expect(store.getInt('wired')).toBe(13);
    scan(runner);
    expect(store.getInt('result')).toBe(16);
    runner.stop();
    await runner.run();
    scan(runner);
    expect(store.getInt('result')).toBe(19);
    await runner.reset();
    scan(runner);
    expect(store.getInt('before')).toBe(10);
    expect(store.getInt('result')).toBe(13);
  });

  it('uses declaration input defaults and instance start inputs before an omitted-input call', async () => {
    const { runner, store } = await running(`${ACCUMULATOR}\n${P(
      'a(); b(); first := a.Q; second := b.Q;',
      'VAR a : Accumulator; b : Accumulator := (Step := 5); END_VAR VAR_EXTERNAL first : INT; second : INT; END_VAR')}`);
    scan(runner);
    expect(store.getInt('first')).toBe(12);
    expect(store.getInt('second')).toBe(15);
    scan(runner);
    expect(store.getInt('first')).toBe(14);
    expect(store.getInt('second')).toBe(20);
  });

  it('keeps nested user FB state self-relative and isolated between wrapper instances', async () => {
    const wrapper = `FUNCTION_BLOCK Wrapper
VAR_INPUT Step : INT := 1; END_VAR
VAR_OUTPUT Q : INT; END_VAR
VAR inner : Accumulator := (Step := 4); END_VAR
inner(Step := Step); Q := inner.Q;
END_FUNCTION_BLOCK`;
    const { runner, store, program } = await running(`${ACCUMULATOR}\n${wrapper}\n${P(
      'a(Step := 1); b(Step := 3); first := a.Q; second := b.q;',
      'VAR a : Wrapper; b : Wrapper; END_VAR VAR_EXTERNAL first : INT; second : INT; END_VAR')}`);
    expect(program.fbInstances).toEqual([]);
    expect(program.jsSource).toContain('__env.fbu["a.inner"]');
    expect(program.jsSource).toContain('__env.fbu["b.inner"]');
    scan(runner);
    scan(runner);
    expect(store.getInt('first')).toBe(12);
    expect(store.getInt('second')).toBe(16);
    await runner.reset();
    scan(runner);
    expect(store.getInt('first')).toBe(11);
    expect(store.getInt('second')).toBe(13);
  });

  it('owns hierarchical TON hosts separately, including initial inputs, snapshot restore and reset', async () => {
    const store = new SignalStore();
    store.register('enableA', 'Signals/enableA', true);
    store.register('enableB', 'Signals/enableB', false);
    const { runner, program } = await running(`${CELL}\n${P(
      'a(Enable := enableA); b(Enable := enableB); first := a.Q; second := b.Q;',
      'VAR a : Cell; b : Cell; END_VAR VAR_EXTERNAL enableA : BOOL; enableB : BOOL; first : BOOL; second : BOOL; END_VAR')}`, {}, store);
    expect(program.fbInstances).toEqual([{ name: 'a.timer', fbType: 'TON' }, { name: 'b.timer', fbType: 'TON' }]);
    expect(program.fbInits).toEqual([{ inst: 'a.timer', values: { PT: 2000 } }, { inst: 'b.timer', values: { PT: 2000 } }]);
    scan(runner, 0.01);
    scan(runner, 0.5);
    const saved = runner.snapshotState();
    expect([...saved.fbs!.keys()]).toEqual(['a.timer', 'b.timer']);
    expect(saved.fbs!.get('a.timer')!.s.get('ET')).toBeCloseTo(500);
    expect(saved.fbs!.get('b.timer')!.s.get('ET')).toBe(0);
    expect(runner.snapshotProblems(saved)).toEqual([]);
    scan(runner, 2);
    expect(store.getBool('first')).toBe(true);
    expect(store.getBool('second')).toBe(false);
    runner.stageSnapshot(saved);
    expect(runner.applyStagedSnapshot()).toEqual({ ok: true });
    expect(runner.watch().get('a.timer.ET')).toBeCloseTo(500);
    scan(runner, 0.1);
    expect(store.getBool('first')).toBe(false);
    store.set('enableB', true);
    scan(runner, 0.01);
    scan(runner, 1.4);
    expect(store.getBool('first')).toBe(true);
    expect(store.getBool('second')).toBe(false);
    await runner.reset();
    expect(runner.watch().get('a.timer.ET')).toBe(0);
    expect(runner.watch().get('b.timer.ET')).toBe(0);
    expect(runner.watch().get('a.timer.PT')).toBe(2000);
    scan(runner, 0.01);
    expect(store.getBool('first')).toBe(false);
    expect(store.getBool('second')).toBe(false);
    scan(runner, 2.01);
    expect(store.getBool('first')).toBe(true);
    expect(store.getBool('second')).toBe(true);
  });

  it('writes PROGRAM variables and external process-image values through IN_OUT in one output batch', async () => {
    const store = new SignalStore();
    store.register('output value', 'Signals/output', 0);
    const createWriter = store.createWriter.bind(store);
    const writers = vi.spyOn(store, 'createWriter').mockImplementation((...args) => {
      const writer = createWriter(...args);
      vi.spyOn(writer, 'setMany');
      return writer;
    });
    const { runner, program } = await running(`${UPDATE}\n${P(
      'f(value := local); f(value := signal); copied := local; observed := signal;',
      'VAR local : INT := 3; f : Updater; END_VAR\nVAR_EXTERNAL\nsignal : INT; (* @signal: output value *)\ncopied : INT; observed : INT;\nEND_VAR')}`, {}, store);
    expect(program.externals.find(e => e.name === 'signal')).toMatchObject({ read: true, written: true });
    expect(runner.writtenSignals).toContain('output value');
    expect(runner.desReadSet()).toContain('output value');
    scan(runner);
    expect(store.getInt('copied')).toBe(4);
    expect(store.getInt('output value')).toBe(1);
    expect(store.getInt('observed')).toBe(1);
    // Observe the identified batch boundary, independent of raw store arguments.
    expect(writers).toHaveBeenCalledTimes(1);
    const batch = writers.mock.results[0].value.setMany;
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenLastCalledWith({ 'output value': 1, copied: 4, observed: 1 });
    scan(runner);
    expect(store.getInt('copied')).toBe(5);
    expect(store.getInt('output value')).toBe(2);
  });

  it('passes IN_OUT through two levels and binds inner references to FB local state and outputs (R2-5)', async () => {
    const middle = `FUNCTION_BLOCK Middle
VAR_IN_OUT data : INT; END_VAR
VAR_OUTPUT Q : INT := 3; END_VAR
VAR local : INT := 4; inner : Updater; END_VAR
inner(value := data); inner(value := local); inner(value := Q); Q := Q + local;
END_FUNCTION_BLOCK`;
    const outer = `FUNCTION_BLOCK Outer
VAR_IN_OUT data : INT; END_VAR
VAR_OUTPUT Q : INT; END_VAR
VAR inner : Middle; END_VAR
inner(data := data); Q := inner.Q;
END_FUNCTION_BLOCK`;
    const { runner, store, program } = await running(`${UPDATE}\n${middle}\n${outer}\n${P(
      'cell(data := signal); result := cell.Q;',
      'VAR cell : Outer; END_VAR VAR_EXTERNAL signal : INT; result : INT; END_VAR')}`);
    expect(program.externals[0]).toMatchObject({ name: 'signal', read: true, written: true });
    scan(runner);
    expect(store.getInt('signal')).toBe(1);
    expect(store.getInt('result')).toBe(9);
    scan(runner);
    expect(store.getInt('signal')).toBe(2);
    expect(store.getInt('result')).toBe(16);
  });

  it('batches write-only transitive external effects and protects system variables at deployment', async () => {
    const { runner, store, program } = await running(`${WRITE}\n${WRAPPER}\n${P(
      'f(value := signal);', 'VAR f : Wrapper; END_VAR VAR_EXTERNAL signal : INT; END_VAR')}`);
    expect(program.externals).toEqual([{ name: 'signal', type: 'INT', read: false, written: true }]);
    expect(runner.desReadSet()).toEqual([]);
    scan(runner);
    expect(store.getInt('signal')).toBe(7);

    const boolWriter = 'FUNCTION_BLOCK BoolWriter VAR_IN_OUT value : BOOL; END_VAR value := FALSE; END_FUNCTION_BLOCK';
    const boolWrapper = 'FUNCTION_BLOCK BoolWrapper VAR_IN_OUT data : BOOL; END_VAR VAR inner : BoolWriter; END_VAR inner(value := data); END_FUNCTION_BLOCK';
    const protectedRunner = new RVPlcRunner(new SignalStore());
    runtimeRunners.push(protectedRunner);
    const diagnostics = await protectedRunner.deploy(`${boolWriter}\n${boolWrapper}\n${P(
      `f(data := ${SYS_FIRST_SCAN});`, `VAR f : BoolWrapper; END_VAR VAR_EXTERNAL ${SYS_FIRST_SCAN} : BOOL; END_VAR`)}`);
    expect(diagnostics).toContainEqual(expect.objectContaining({ severity: 'error', message: expect.stringContaining('read-only system variable') }));
    expect(protectedRunner.state).toBe('error');
  });

  it('prepends a shared compiled library into two independent program sandboxes', async () => {
    const library = compileLibrary(`${ADD}\n${ACCUMULATOR}`, { id: 'shared-library' });
    const source = P('cell(); result := AddOffset(cell.Q);', 'VAR cell : Accumulator; END_VAR VAR_EXTERNAL result : INT; END_VAR');
    const a = await running(source, { libraries: [library] });
    const b = await running(source.replace('PROGRAM Main', 'PROGRAM Other'), { libraries: [library] });
    expect(a.program.jsSource.indexOf('function __user_ADDOFFSET')).toBeLessThan(a.program.jsSource.indexOf('function scan'));
    scan(a.runner);
    scan(a.runner);
    scan(b.runner);
    expect(a.store.getInt('result')).toBe(16);
    expect(b.store.getInt('result')).toBe(14);
    await a.runner.reset();
    scan(a.runner);
    scan(b.runner);
    expect(a.store.getInt('result')).toBe(14);
    expect(b.store.getInt('result')).toBe(16);
  });
});

describe('user POU DES journal (F4)', () => {
  it('detects internal state changes even without a PROGRAM VAR or output write', async () => {
    const { runner } = await running(`${ACCUMULATOR}\n${P('a();', 'VAR a : Accumulator; END_VAR')}`);
    for (let i = 0; i < 3; i++) expect(runner.scanAt(0)).toEqual({ outputsChanged: false, memChanged: true, fbChanged: false });
    expect(runner.lastError).toBeNull();
  });

  it('detects retained-input changes and settles after the input stabilises', async () => {
    const fb = 'FUNCTION_BLOCK Retained VAR_INPUT value : INT; END_VAR END_FUNCTION_BLOCK';
    const { runner } = await running(`${fb}\n${P('a(value := input);',
      'VAR a : Retained; END_VAR VAR_EXTERNAL input : INT; END_VAR')}`);
    expect(runner.scanAt(0, new Map([['input', 7]])).memChanged).toBe(true);
    expect(runner.scanAt(0, new Map([['input', 7]])).memChanged).toBe(false);
    expect(runner.scanAt(0, new Map([['input', 9]])).memChanged).toBe(true);
    expect(runner.scanAt(0, new Map([['input', 9]])).memChanged).toBe(false);
    expect(runner.lastError).toBeNull();
  });

  it('compares net state after RETURN across nested FBs and ignores fresh FUNCTION locals', async () => {
    const library = `FUNCTION Fresh : INT VAR local : INT; END_VAR local := local + 1; Fresh := local; END_FUNCTION
FUNCTION_BLOCK Inner VAR state : INT; END_VAR
state := state + Fresh(); state := state - 1; RETURN; state := 99;
END_FUNCTION_BLOCK
FUNCTION_BLOCK Outer VAR inner : Inner; END_VAR inner(); END_FUNCTION_BLOCK`;
    const { runner } = await running(P('a();', 'VAR a : Outer; END_VAR'), { libraries: [library] });
    expect(runner.scanAt(0)).toEqual({ outputsChanged: false, memChanged: false, fbChanged: false });
    expect(runner.scanAt(0).memChanged).toBe(false);
    expect(runner.lastError).toBeNull();
  });

  it('journals nested IN_OUT writes to PROGRAM state, FB state and outputs', async () => {
    const middle = `FUNCTION_BLOCK Middle VAR_IN_OUT data : INT; END_VAR
VAR local : INT; inner : Updater; END_VAR VAR_OUTPUT Q : INT; END_VAR
inner(value := data); inner(value := local); inner(value := Q); END_FUNCTION_BLOCK`;
    const { runner } = await running(`${UPDATE}\n${middle}\n${P('a(data := state);', 'VAR a : Middle; state : INT; END_VAR')}`);
    expect(runner.scanAt(0).memChanged).toBe(true);
    expect(runner.snapshotState().mem).toEqual(new Map([['state', 1], ['a.local', 1], ['a.Q', 1]]));
    expect(runner.scanAt(0).memChanged).toBe(true);
    expect(runner.lastError).toBeNull();
  });

  it('does not count an IN_OUT external write as persistent memory', async () => {
    const { runner, store } = await running(`${WRITE}\n${P('a(value := output);',
      'VAR a : Writer; END_VAR VAR_EXTERNAL output : INT; END_VAR')}`);
    expect(runner.scanAt(0)).toEqual({ outputsChanged: true, memChanged: false, fbChanged: false });
    expect(store.getInt('output')).toBe(7);
    expect(runner.scanAt(0)).toEqual({ outputsChanged: false, memChanged: false, fbChanged: false });
  });

  it('uses Object.is for stable NaN and signed zero in user state', async () => {
    const nan = await running(`FUNCTION_BLOCK Invalid VAR value : REAL; END_VAR value := SQRT(-1.0); END_FUNCTION_BLOCK
      ${P('a();', 'VAR a : Invalid; END_VAR')}`);
    expect(nan.runner.scanAt(0).memChanged).toBe(true);
    expect(nan.runner.scanAt(0).memChanged).toBe(false);
    const zero = await running(`FUNCTION_BLOCK Signed VAR value : REAL; END_VAR value := -value; END_FUNCTION_BLOCK
      ${P('a();', 'VAR a : Signed; END_VAR')}`);
    expect(zero.runner.scanAt(0).memChanged).toBe(true);
    expect(Object.is(zero.runner.snapshotState().mem!.get('a.value'), -0)).toBe(true);
    expect(zero.runner.scanAt(0).memChanged).toBe(true);
    expect(Object.is(zero.runner.snapshotState().mem!.get('a.value'), 0)).toBe(true);
  });
});

const WRITE = 'FUNCTION_BLOCK Writer VAR_IN_OUT value : INT; END_VAR value := 7; END_FUNCTION_BLOCK';
const READ = 'FUNCTION_BLOCK Reader VAR_IN_OUT value : INT; END_VAR VAR_OUTPUT Q : INT; END_VAR Q := value; END_FUNCTION_BLOCK';
const UPDATE = 'FUNCTION_BLOCK Updater VAR_IN_OUT value : INT; END_VAR value := value + 1; END_FUNCTION_BLOCK';
const WRAPPER = 'FUNCTION_BLOCK Wrapper VAR_IN_OUT value : INT; END_VAR VAR inner : Writer; END_VAR inner(value := value); END_FUNCTION_BLOCK';

describe('VAR_IN_OUT references and transitive effects (R1-10/R2-5)', () => {
  it.each([
    [WRITE, false, true], [READ, true, false], [UPDATE, true, true],
    ['FUNCTION_BLOCK Unused VAR_IN_OUT value : INT; END_VAR END_FUNCTION_BLOCK', false, false],
  ])('applies only actual read/write effects', (fb, read, written) => {
    const name = fb.match(/FUNCTION_BLOCK (\w+)/)![1];
    const unit = ok(`${fb}\n${P('f(value := signal);', `VAR f : ${name}; END_VAR VAR_EXTERNAL signal : INT; END_VAR`)}`);
    expect(unit.pous.get('program::' + name.toUpperCase())!.inOutEffects.get('value')).toEqual({ read, written });
    expect(unit.pous.get('MAIN')!.externals).toEqual([{ name: 'signal', type: 'INT', read, written }]);
  });

  it('propagates an external write through two wrappers and keeps signal pragmas', () => {
    const outer = 'FUNCTION_BLOCK Outer VAR_IN_OUT data : INT; END_VAR VAR w : Wrapper; END_VAR w(value := data); END_FUNCTION_BLOCK';
    const unit = ok(`${WRITE}\n${WRAPPER}\n${outer}\n${P('w(data := signal);', 'VAR w : Outer; END_VAR\nVAR_EXTERNAL\nsignal : INT; (* @signal: output value *)\nEND_VAR')}`);
    expect(unit.pous.get('MAIN')!.externals).toEqual([{ name: 'signal', type: 'INT', read: false, written: true, signalName: 'output value' }]);
    expect(unit.pous.get('program::WRAPPER')!.inOutEffects.get('value')).toEqual({ read: false, written: true });
    expect(unit.pous.get('program::OUTER')!.inOutEffects.get('data')).toEqual({ read: false, written: true });
    expect(unit.pous.get('MAIN')!.diagnostics).toEqual([]);
  });

  it('allows PROGRAM state and FB state, outputs and IN_OUT pass-through', () => {
    const wrapper = `FUNCTION_BLOCK StateWrapper
VAR_IN_OUT data : INT; END_VAR
VAR_OUTPUT result : INT; END_VAR
VAR state : INT; inner : Writer; END_VAR
inner(value := data); inner(value := state); inner(value := result);
END_FUNCTION_BLOCK`;
    const unit = ok(`${WRITE}\n${wrapper}\n${P('w(data := state);', 'VAR state : INT; w : StateWrapper; END_VAR')}`);
    for (const name of ['data', 'state', 'result']) expect(unit.pous.get('program::STATEWRAPPER')!.symbols.lookup(name)!.written).toBe(true);
    expect(unit.pous.get('MAIN')!.symbols.lookup('state')!.written).toBe(true);
  });

  it.each(['1', 'signal + 1', 'TRUE', 'c', 't.Q'])('rejects non-lvalue/constant IN_OUT actual %s', expr => {
    expect(errors(`${WRITE}\n${P(`f(value := ${expr});`, 'VAR signal : INT; f : Writer; t : TON; END_VAR VAR CONSTANT c : INT := 1; END_VAR')}`)).toMatch(/requires an assignable lvalue/);
  });

  it('rejects FB inputs as IN_OUT actuals and refuses implicit reference widening', () => {
    expect(errors(`${WRITE}\nFUNCTION_BLOCK Wrapper VAR_INPUT value : INT; END_VAR VAR inner : Writer; END_VAR inner(value := value); END_FUNCTION_BLOCK`)).toMatch(/requires an assignable lvalue/);
    expect(errors(`${WRITE}\n${P('f(value := signal);', 'VAR signal : DINT; f : Writer; END_VAR')}`)).toMatch(/expects exactly INT, got DINT/);
  });

  it('rejects aliases with case-insensitive lvalue identity', () => {
    const pair = 'FUNCTION_BLOCK Pair VAR_IN_OUT a : INT; b : INT; END_VAR END_FUNCTION_BLOCK';
    expect(errors(`${pair}\n${P('f(a := value, b := VALUE);', 'VAR f : Pair; value : INT; END_VAR')}`)).toMatch(/IN_OUT aliasing/);
  });

  it('requires IN_OUT at every call, while ordinary inputs can be retained', () => {
    expect(errors(`${WRITE}\n${P('f();', 'VAR f : Writer; END_VAR')}`)).toMatch(/missing IN_OUT parameter 'value'/);
    expect(errors(`${WRITE}\n${P('', 'VAR signal : INT; f : Writer := (value := signal); END_VAR')}`)).toMatch(/IN_OUT cannot be bound in an FB initializer/);
    ok(`${CELL}\n${P('f(); f(Enable := FALSE); f();', 'VAR f : Cell; END_VAR')}`);
  });

  it('records system-variable writes and effects passed into standard FB inputs', () => {
    const unit = ok(`${WRAPPER}\n${WRITE}\n${P('f(value := RV_ScanCount);', 'VAR f : Wrapper; END_VAR VAR_EXTERNAL RV_ScanCount : INT; END_VAR')}`);
    expect(unit.pous.get('MAIN')!.externals[0]).toMatchObject({ name: 'RV_ScanCount', written: true, read: false });
    const counter = 'FUNCTION_BLOCK Counter VAR_IN_OUT count : INT; END_VAR VAR t : CTU; END_VAR t(CV => count); END_FUNCTION_BLOCK';
    expect(ok(counter).pous.get('program::COUNTER')!.inOutEffects.get('count')).toEqual({ read: false, written: true });
  });

  it('does not throw during effect propagation over an invalid declaration', () => {
    expect(() => compileSt('FUNCTION_BLOCK Bad VAR_IN_OUT _value : INT; END_VAR END_FUNCTION_BLOCK PROGRAM Main VAR b : Bad; x : INT; END_VAR b(_value := x); END_PROGRAM')).not.toThrow();
  });
});

describe('PLCLibrary front end', () => {
  it('compiles a library independently and lets programs consume sources or the result', () => {
    const library = compileLibrary(`${ADD}\n${CELL}`, { id: 'shared-library' });
    checked(library);
    expect([...library.signatures.keys()]).toEqual(['shared-library::ADDOFFSET', 'shared-library::CELL']);
    expect(library.program).toBeUndefined();
    const program = P('x := AddOffset(3); c(Enable := TRUE);', 'VAR x : INT; c : Cell; END_VAR');
    for (const input of [library, { source: library.source, id: 'shared-library' }, library.source]) {
      const unit = ok(program, { libraries: [input] });
      expect(unit.pous.get('MAIN')!.fbInstances[0].fbType).toBe(`${typeof input === 'string' ? 'library:1' : input.id}::CELL`);
    }
    ok(P('x := AddOffset(5);', 'VAR x : INT; END_VAR'), { libraries: [library] });
  });

  it('checks cross-library references and effects', () => {
    const unit = ok(P('f(value := signal);', 'VAR f : Wrapper; END_VAR VAR_EXTERNAL signal : INT; END_VAR'), {
      libraries: [{ source: WRAPPER, id: 'wrapper-library' }, { source: WRITE, id: 'writer-library' }],
    });
    expect(unit.pous.get('MAIN')!.externals[0]).toMatchObject({ written: true, read: false });
  });

  it('carries dependencies with independently compiled library results', () => {
    const writer = compileLibrary(WRITE, { id: 'writer-library' });
    const wrapper = compileLibrary(WRAPPER, { id: 'wrapper-library', libraries: [writer] });
    checked(wrapper);
    const unit = ok(P('f(value := signal);', 'VAR f : Wrapper; END_VAR VAR_EXTERNAL signal : INT; END_VAR'), { libraries: [writer, wrapper] });
    expect(unit.pous.get('MAIN')!.externals[0]).toMatchObject({ written: true, read: false });
  });

  it('rejects a PROGRAM in a library with library-local attribution', () => {
    const library = compileLibrary(P(), { id: 'invalid-library' });
    expect(library.diagnostics).toContainEqual(expect.objectContaining({ severity: 'error', sourceId: 'invalid-library', line: 1, message: expect.stringContaining('PROGRAM is not allowed') }));
  });

  it.each(['TON', 'SIN', 'SHL'])('rejects a standard FB/function name clash: %s', name => {
    expect(compileLibrary(`FUNCTION_BLOCK ${name} END_FUNCTION_BLOCK`).diagnostics.some(d => /clashes/.test(d.message))).toBe(true);
  });

  it('rejects duplicate library and source POU names case-insensitively', () => {
    expect(errors(P(), { libraries: [{ id: 'first', source: CELL }, { id: 'second', source: CELL.replace('Cell', 'cell') }] })).toMatch(/clashes/);
    expect(errors(`${CELL}\n${P()}`, { libraries: [CELL] })).toMatch(/clashes/);
  });

  it('attributes library syntax, type and cycle errors to the library', () => {
    for (const source of [
      'FUNCTION broken INT END_FUNCTION',
      'FUNCTION broken : INT broken := missing; END_FUNCTION',
      'FUNCTION broken : INT broken := broken(); END_FUNCTION',
    ]) {
      const result = compileSt(P(), { libraries: [{ source, id: 'broken-library' }] });
      expect(result.program).toBeUndefined();
      expect(result.diagnostics.filter(d => d.severity === 'error').every(d => d.sourceId === 'broken-library')).toBe(true);
    }
  });
});

describe('reserved words and existing PROGRAM regressions', () => {
  it.each(['FUNCTION', 'END_FUNCTION', 'FUNCTION_BLOCK', 'END_FUNCTION_BLOCK', 'VAR_INPUT', 'VAR_OUTPUT', 'VAR_IN_OUT'])('explains reserved identifier %s', name => {
    expect(errors(P('', `VAR ${name} : INT; END_VAR`))).toContain(`${name} is reserved`);
  });

  it('keeps a PROGRAM compilation unit valid and runnable', () => {
    const result = compileSt(P('x := 1;', 'VAR x : INT; END_VAR'));
    checked(result);
    expect(result.program!.name).toBe('Main');
  });

  it('preserves existing PROGRAM names which also name a built-in', () => {
    for (const name of ['TON', 'SIN']) {
      const result = compileSt(`PROGRAM ${name} VAR t : TON; x : REAL; END_VAR t(); x := SIN(0); END_PROGRAM`);
      expect(result.diagnostics).toEqual([]);
      expect(result.program).toBeDefined();
    }
  });

  const corpus = import.meta.glob<string>(['../../realvirtual-WebViewer-Private~/tests/fixtures/st-des-corpus/corpus/*.st', '../../realvirtual-WebViewer-Private~/tests/fixtures/st-des-corpus/negatives/*.st'], { query: '?raw', import: 'default', eager: true });
  it('checks the complete existing corpus for new reserved identifier collisions', () => {
    expect(Object.keys(corpus)).toHaveLength(48);
    const newKeywords = new Set(['Function', 'EndFunction', 'FunctionBlock', 'EndFunctionBlock', 'VarInput', 'VarOutput', 'VarInOut']);
    for (const source of Object.values(corpus)) {
      const lex = stLexer.tokenize(source);
      expect(lex.errors).toEqual([]);
      expect(lex.tokens.filter(t => newKeywords.has(t.tokenType.name))).toEqual([]);
    }
  });

  it('preserves byte-identical JS and DES findings against the legacy PROGRAM pipeline', () => {
    for (const source of Object.values(corpus)) {
      const lex = stLexer.tokenize(source);
      stParser.input = lex.tokens;
      const cst = stParser.program();
      expect(stParser.errors).toEqual([]);
      const ast = buildAst(cst);
      const legacy = typecheck(ast);
      const generated = generateProgram(ast, legacy.symbols);
      const result = compileSt(source);
      expect(result.diagnostics).toEqual(legacy.diagnostics);
      expect(result.program!.jsSource).toBe(generated.jsSource);
      expect(result.program!.desJsSource).toBe(generated.desJsSource);
      expect(result.program!.desFindings).toEqual(checkDesSuitability(ast, legacy.symbols, lex.groups.comments ?? []));
      expect(result.program!.externals.map(({ name, read, written }) => ({ name, read, written }))).toEqual(legacy.externals.map(({ name, read, written }) => ({ name, read, written })));
    }
  });
});

describe('PLCopen opaque handles (chunk 3a)', () => {
  it('reports handles separately from scalar mem and emits no scalar handle initializer', () => {
    const result = compileSt(P('', 'VAR axis : AXIS_REF; group : axes_group_ref; n : INT; END_VAR'));
    checked(result);
    expect(result.program!.motionHandles).toEqual([{ name: 'axis', kind: 'AXIS' }, { name: 'group', kind: 'AXES_GROUP' }]);
    expect(result.program!.vars).toEqual([{ name: 'n', type: 'INT' }]);
    expect(result.program!.jsSource).not.toMatch(/__env\.mem\.(axis|group)/);
  });

  it.each([
    P('', 'VAR_EXTERNAL h : AXIS_REF; END_VAR'),
    P('', 'VAR CONSTANT h : AXES_GROUP_REF := 0; END_VAR'),
    P('', 'VAR h : AXIS_REF := 0; END_VAR'),
    P('', 'VAR h : AXES_GROUP_REF := (Axis := 0); END_VAR'),
    'FUNCTION F : AXIS_REF END_FUNCTION',
    'FUNCTION F : INT VAR h : AXIS_REF; END_VAR END_FUNCTION',
    'FUNCTION_BLOCK F VAR h : AXES_GROUP_REF; END_VAR END_FUNCTION_BLOCK',
    'FUNCTION_BLOCK F VAR_INPUT h : AXIS_REF; END_VAR END_FUNCTION_BLOCK',
    'FUNCTION_BLOCK F VAR_OUTPUT h : AXIS_REF; END_VAR END_FUNCTION_BLOCK',
    'FUNCTION_BLOCK F VAR_IN_OUT h : AXIS_REF; END_VAR END_FUNCTION_BLOCK',
  ])('rejects forbidden handle declarations: %s', source => { errors(source); });

  it.each(['h := h;', 'h := 1;', 'n := h;', 'n := h + 1;', 'b := h = h;',
    'b := h <> h;', 'IF h THEN END_IF;', 'n := REAL_TO_INT(h);', 'n := SEL(TRUE, h, h);',
    't(IN := h);', 't(ET => h);', 'FOR h := 0 TO 1 DO END_FOR;'])('rejects computed/assigned handles: %s', body => {
    expect(errors(P(body, 'VAR h : AXIS_REF; n : INT; b : BOOL; t : TON; END_VAR'))).toMatch(/opaque|motion handle|control variable/);
  });

  it('only passes compatible variables to the required Axis / AxesGroup motion host input', () => {
    Reflect.set(FB_SIGNATURES, 'TEST_AXIS', { inputs: { Axis: 'AXIS_REF', Execute: 'BOOL' }, outputs: { Done: 'BOOL' }, motion: true });
    Reflect.set(FB_SIGNATURES, 'TEST_GROUP', { inputs: { AxesGroup: 'AXES_GROUP_REF' }, outputs: {}, motion: true });
    Reflect.set(FB_SIGNATURES, 'TEST_OTHER', { inputs: { Axis: 'AXIS_REF' }, outputs: {} });
    try {
      const decl = 'VAR h : AXIS_REF; g : AXES_GROUP_REF; a : TEST_AXIS; stop : TEST_AXIS; m : TEST_GROUP; other : TEST_OTHER; END_VAR';
      const result = compileSt(P('a(axis := h, Execute := TRUE); stop(Axis := h); m(axesgroup := g);', decl));
      checked(result);
      expect(result.program!.jsSource).toContain('Axis: "h"');
      expect(result.program!.jsSource).toContain('AxesGroup: "g"');
      for (const body of ['a();', 'a(Axis := g);', 'm(AxesGroup := h);', 'a(Axis := 0);', 'a(Axis := h + 1);',
        'other(Axis := h);', 'a(Axis := a.Axis);']) errors(P(body, decl));
      errors(P('', 'VAR h : AXIS_REF; a : TEST_AXIS := (Axis := h); END_VAR'));
      errors('FUNCTION_BLOCK Wrapper VAR a : TEST_AXIS; END_VAR END_FUNCTION_BLOCK');
    } finally {
      for (const type of ['TEST_AXIS', 'TEST_GROUP', 'TEST_OTHER']) Reflect.deleteProperty(FB_SIGNATURES, type);
    }
  });

  it('predeclares read-only INT direction/buffer constants and preserves JS when they are unused', () => {
    const result = compileSt(P('n := mcPositiveDirection + mcShortestWay + mcNegativeDirection + mcCurrentDirection + mcAborting + mcBuffered;', 'VAR n : INT; END_VAR'));
    checked(result);
    const env = { mem: {} as Record<string, number>, ext: {}, fb: {} };
    new Function('__env', `${result.program!.jsSource}; scan(__env);`)(env);
    expect(env.mem.n).toBe(11);
    expect(errors(P('mcAborting := 1;'))).toMatch(/constant/);
    errors(P('', 'VAR mcBuffered : INT; END_VAR'));
    const source = P('n := 1;', 'VAR n : INT; END_VAR');
    expect(compileSt(source).program!.jsSource).toBe(compileSt(source.replace('n := 1;', 'n := mcBuffered;')).program!.jsSource);
  });
});


it('writes user FB inputs persistently and only replaces explicitly supplied inputs', async () => {
  const cell = `FUNCTION_BLOCK Pair VAR_INPUT A, B : INT; END_VAR
    VAR_OUTPUT Q : INT; END_VAR Q := A + B; END_FUNCTION_BLOCK`;
  const { runner, store } = await running(`${cell}\n${P(
    'IF n = 0 THEN c.A := 3; c.B := 4; ELSE c(); first := c.Q; c(A := 5); second := c.Q; c(); third := c.Q; END_IF; n := n + 1;',
    'VAR c : Pair; n : INT; END_VAR VAR_EXTERNAL first, second, third : INT; END_VAR')}`);
  scan(runner); scan(runner);
  expect(store.getInt('first')).toBe(7);
  expect(store.getInt('second')).toBe(9);
  expect(store.getInt('third')).toBe(9);
  expect(errors(`${cell}\n${P('c.Q := 1;', 'VAR c : Pair; END_VAR')}`)).toMatch(/VAR_INPUT/);
});
