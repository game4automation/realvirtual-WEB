// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plc-st-monarch.test.ts — plan-242 Phase 3 (ST Monarch grammar as pure data).
 *
 * The Monarch definition is exported as a plain object so it can be verified
 * WITHOUT loading Monaco:
 *  - keywords are matched case-insensitively (`ignoreCase: true` + canonical
 *    keyword list),
 *  - TIME literals are their own token class ('number.time') and the rule's
 *    regex accepts the same forms as the chevrotain lexer,
 *  - hex / real / int literal classes and the FB-type list are present,
 *  - the language configuration carries the ST comment toggles.
 */

import { describe, it, expect } from 'vitest';
import { allTokens, Identifier } from '@rv-private/plc/st-compiler/st-lexer';
import { ELEMENTARY_TYPES } from '@rv-private/plc/st-compiler/st-types';
import {
  ST_MONARCH,
  ST_LANGUAGE_CONFIGURATION,
  ST_KEYWORDS,
  ST_TYPE_KEYWORDS,
  ST_FB_TYPES,
  ST_MOTION_CONSTANTS,
  ST_TIME_LITERAL_RE,
  ST_HEX_LITERAL_RE,
} from '@rv-private/plugins/plc/st-monarch';

type Rule = [RegExp, unknown, ...unknown[]];

function rootRules(): Rule[] {
  return ST_MONARCH.tokenizer.root as unknown as Rule[];
}

/** Finds the first root rule whose action (string form) equals `token`. */
function ruleWithToken(token: string): Rule | undefined {
  return rootRules().find((r) => r[1] === token);
}

function matchesWhole(re: RegExp, text: string): boolean {
  const m = new RegExp(re.source, re.flags).exec(text);
  return m !== null && m[0] === text;
}

/** Execute ordered Monarch data rules, including state changes, without loading Monaco. */
function tokenize(source: string): { text: string; token: string }[] {
  const tokens: { text: string; token: string }[] = [];
  const states = ['root'];
  while (source.length) {
    const rules = ST_MONARCH.tokenizer[states.at(-1)! as keyof typeof ST_MONARCH.tokenizer] as unknown as Rule[];
    const rule = rules.find(([regex]) => new RegExp(`^(?:${regex.source})`, 'i').test(source));
    if (!rule) throw new Error(`No token rule for ${source}`);
    const text = new RegExp(`^(?:${rule[0].source})`, 'i').exec(source)![0];
    let token = rule[1];
    if (typeof token === 'object') {
      const cases = (token as { cases: Record<string, string> }).cases;
      const key = Object.keys(cases).find(key => key !== '@default' &&
        (ST_MONARCH[key.slice(1) as 'keywords'] as readonly string[]).some(word => word.toUpperCase() === text.toUpperCase()));
      token = cases[key ?? '@default'];
    }
    tokens.push({ text, token: token as string });
    if (rule[2] === '@pop') states.pop();
    else if (typeof rule[2] === 'string') states.push(rule[2].slice(1));
    source = source.slice(text.length);
  }
  return tokens;
}

describe('ST Monarch grammar — keywords', () => {
  it('covers every compiler keyword and elementary type', () => {
    const editorKeywords = [...ST_KEYWORDS, ...ST_TYPE_KEYWORDS] as readonly string[];
    const compilerKeywords = allTokens.filter(token => token.LONGER_ALT === Identifier);
    expect(compilerKeywords.length).toBeGreaterThan(0);
    for (const token of compilerKeywords) {
      expect(token.PATTERN).toBeInstanceOf(RegExp);
      expect(editorKeywords).toContain((token.PATTERN as RegExp).source.toUpperCase());
    }
    for (const type of ELEMENTARY_TYPES) expect(ST_TYPE_KEYWORDS).toContain(type);
  });
  it('is case-insensitive (ignoreCase: true)', () => {
    expect(ST_MONARCH.ignoreCase).toBe(true);
  });

  it('classifies the ST structure keywords', () => {
    for (const kw of ['PROGRAM', 'END_PROGRAM', 'FUNCTION', 'END_FUNCTION', 'FUNCTION_BLOCK', 'END_FUNCTION_BLOCK',
      'VAR_EXTERNAL', 'VAR_INPUT', 'VAR_OUTPUT', 'VAR_IN_OUT', 'VAR', 'CONSTANT', 'END_VAR',
      'IF', 'THEN', 'ELSIF', 'ELSE', 'END_IF', 'CASE', 'FOR', 'WHILE', 'REPEAT', 'UNTIL',
      'AND', 'OR', 'XOR', 'NOT', 'MOD', 'TRUE', 'FALSE', 'EXIT', 'CONTINUE', 'RETURN', 'VAR_TEMP', 'RETAIN', 'PERSISTENT']) {
      expect(ST_KEYWORDS).toContain(kw);
    }
    // Monarch keyword matching goes through the identifier rule's cases:
    const identRule = rootRules().find(
      (r) => typeof r[1] === 'object' && r[1] !== null && 'cases' in (r[1] as object),
    );
    expect(identRule).toBeDefined();
    const cases = (identRule![1] as { cases: Record<string, string> }).cases;
    expect(cases['@keywords']).toBe('keyword');
    expect(cases['@typeKeywords']).toBe('type');
    expect(cases['@fbTypes']).toBe('type.identifier');
    expect(cases['@motionConstants']).toBe('constant');
    // The monarch object exposes the same lists under the case names.
    expect(ST_MONARCH.keywords).toEqual([...ST_KEYWORDS]);
    expect(ST_MONARCH.typeKeywords).toEqual([...ST_TYPE_KEYWORDS]);
    expect(ST_MONARCH.fbTypes).toEqual([...ST_FB_TYPES]);
    expect(ST_MONARCH.motionConstants).toEqual(ST_MOTION_CONSTANTS);
  });

  it('lists elementary and opaque types, standard and PLCopen FBs', () => {
    // plan-2669 P2a FRAME_REF: the frame handle is an opaque type alongside the axis handles.
    expect([...ST_TYPE_KEYWORDS].sort()).toEqual([...ELEMENTARY_TYPES, 'ARRAY', 'AXIS_REF', 'AXES_GROUP_REF', 'FRAME_REF'].sort());
    expect(ST_FB_TYPES).toEqual(expect.arrayContaining(['TON', 'TOF', 'TP', 'CTU', 'CTD', 'CTUD', 'R_TRIG', 'F_TRIG', 'RS', 'SR', 'MC_POWER', 'MC_MOVELINEARABSOLUTE']));
    // plan-2404 P1 adds MC_SetCoordinateTransform (work-object frame / PCS): named, not only counted.
    expect(ST_FB_TYPES).toContain('MC_SETCOORDINATETRANSFORM');
    expect(ST_FB_TYPES).toContain('MC_TRACKCONVEYORBELT');
    // plan-2669 P2a also adds the MC_TrackFrame compiler signature.
    expect(ST_FB_TYPES).toContain('MC_TRACKFRAME');
    expect(ST_FB_TYPES).toHaveLength(31);
  });

  it('highlights the supported MC_Direction and MC_BufferMode constants as whole identifiers', () => {
    expect(ST_MOTION_CONSTANTS).toEqual(expect.arrayContaining([
      'mcPositiveDirection', 'mcShortestWay', 'mcNegativeDirection', 'mcCurrentDirection',
      'mcAborting', 'mcBuffered',
    ]));
    const identRule = rootRules().find(
      (r) => typeof r[1] === 'object' && r[1] !== null && 'cases' in (r[1] as object),
    )!;
    for (const name of ST_MOTION_CONSTANTS) {
      expect(matchesWhole(identRule[0], name)).toBe(true);
      expect(ST_KEYWORDS as readonly string[]).not.toContain(name.toUpperCase());
      expect(ST_TYPE_KEYWORDS as readonly string[]).not.toContain(name.toUpperCase());
    }
  });
});

describe('ST Monarch grammar — literals', () => {
  it('tokenizes based/typed literals, powers and CASE ranges before their prefixes', () => {
    const tokens = tokenize('2#1010_0101 8#1_7 16#CA_FE INT#5 DINT#16#F_F LREAL#-2.5 BOOL#TRUE TIME#1s ** 1..5');
    expect(tokens.filter(token => token.token !== 'white')).toEqual([
      { text: '2#1010_0101', token: 'number' }, { text: '8#1_7', token: 'number' },
      { text: '16#CA_FE', token: 'number.hex' }, { text: 'INT#5', token: 'number.typed' },
      { text: 'DINT#16#F_F', token: 'number.typed' }, { text: 'LREAL#-2.5', token: 'number.typed' },
      { text: 'BOOL#TRUE', token: 'number.typed' }, { text: 'TIME#1s', token: 'number.time' },
      { text: '**', token: 'operator' }, { text: '1', token: 'number' },
      { text: '..', token: 'delimiter' }, { text: '5', token: 'number' },
    ]);
  });
  it('highlights array types, OF and index brackets', () => {
    expect(tokenize('array[1..3] of INT').filter(t => t.token !== 'white')).toEqual([
      { text: 'array', token: 'type' }, { text: '[', token: '@brackets' },
      { text: '1', token: 'number' }, { text: '..', token: 'delimiter' },
      { text: '3', token: 'number' }, { text: ']', token: '@brackets' },
      { text: 'of', token: 'keyword' }, { text: 'INT', token: 'type' },
    ]);
  });

  it('highlights dollar escapes and confines unterminated strings to their line', () => {
    for (const text of ["'plain'", "'it$'s'", "'cost $$'", "''"]) {
      expect(tokenize(text)).toEqual([{ text, token: 'string' }]);
    }
    const tokens = tokenize("'unfinished\nPROGRAM Main");
    expect(tokens[0]).toEqual({ text: "'unfinished", token: 'string.invalid' });
    expect(tokens).toContainEqual({ text: 'PROGRAM', token: 'keyword' });
  });

  it('TIME literals are a dedicated token class (number.time)', () => {
    const rule = ruleWithToken('number.time');
    expect(rule).toBeDefined();
    expect(rule![0].source).toBe(ST_TIME_LITERAL_RE.source);
  });

  it('the TIME regex accepts the lexer-supported forms', () => {
    for (const lit of ['T#2s', 'T#500ms', 'T#1m30s', 'T#1.5s', 'TIME#2s', 't#10ms']) {
      // ignoreCase is applied by Monarch at runtime — emulate with the i flag.
      expect(matchesWhole(new RegExp(ST_TIME_LITERAL_RE.source, 'i'), lit)).toBe(true);
    }
    expect(matchesWhole(new RegExp(ST_TIME_LITERAL_RE.source, 'i'), 'T#')).toBe(false);
    expect(matchesWhole(new RegExp(ST_TIME_LITERAL_RE.source, 'i'), 'T#2x')).toBe(false);
  });

  it('hex literals are a dedicated token class (number.hex) matching 16#FF', () => {
    const rule = ruleWithToken('number.hex');
    expect(rule).toBeDefined();
    expect(matchesWhole(ST_HEX_LITERAL_RE, '16#FF')).toBe(true);
    expect(matchesWhole(ST_HEX_LITERAL_RE, '16#dead_BEEF')).toBe(true);
  });

  it('real and int literal classes exist', () => {
    expect(ruleWithToken('number.float')).toBeDefined();
    expect(ruleWithToken('number')).toBeDefined();
  });

  it('TIME literal rule precedes the identifier rule (T# must not lex as identifier)', () => {
    const rules = rootRules();
    const timeIdx = rules.findIndex((r) => r[1] === 'number.time');
    const identIdx = rules.findIndex(
      (r) => typeof r[1] === 'object' && r[1] !== null && 'cases' in (r[1] as object),
    );
    expect(timeIdx).toBeGreaterThanOrEqual(0);
    expect(timeIdx).toBeLessThan(identIdx);
  });
});

describe('ST Monarch grammar — comments + configuration', () => {
  it('keeps attribute pragmas in an annotation state, including across lines', () => {
    const tokens = tokenize("{attribute\n'hide'} INT#5");
    expect(tokens.slice(0, 3).map(token => token.token)).toEqual(Array(3).fill('comment.annotation'));
    expect(tokens.at(-1)).toEqual({ text: 'INT#5', token: 'number.typed' });
    expect(tokenize("// {attribute 'hide'}")[0].token).toBe('comment');
  });
  it('block comments (* *) enter a comment state; // is a line comment', () => {
    const rules = rootRules();
    const block = rules.find((r) => r[0].source === '\\(\\*');
    expect(block).toBeDefined();
    expect(block![2]).toBe('@blockComment');
    expect(ST_MONARCH.tokenizer).toHaveProperty('blockComment');
    const line = rules.find((r) => r[0].source === '\\/\\/.*$');
    expect(line).toBeDefined();
    expect(line![1]).toBe('comment');
  });

  it('language configuration exposes the ST comment toggles + parens', () => {
    expect(ST_LANGUAGE_CONFIGURATION.comments.lineComment).toBe('//');
    expect(ST_LANGUAGE_CONFIGURATION.comments.blockComment).toEqual(['(*', '*)']);
    expect(ST_LANGUAGE_CONFIGURATION.brackets).toEqual([['(', ')']]);
  });
});


describe('Phase 2 editor scope', () => {
  it('highlights built-ins only when followed by an opening parenthesis', () => {
    const rule = ruleWithToken('predefined');
    expect(rule).toBeDefined();
    for (const word of ['SHL', 'SHR', 'ROL', 'ROR']) {
      expect(ST_MONARCH.keywords).not.toContain(word);
      const re = new RegExp(rule![0].source, 'i');
      expect(re.exec(`${word.toLowerCase()} (1, 2)`)?.[0]).toBe(word.toLowerCase());
      expect(re.test(`${word} := 1;`)).toBe(false);
      expect(re.test(`${word}Value(1, 2)`)).toBe(false);
    }
  });
  it('matches => as one operator, with the multi-character alternative first', () => {
    const re = ruleWithToken('operator')![0];
    for (const op of ['=>', ':=', '<>', '>=', '<=', '=', '>']) expect(matchesWhole(re, op)).toBe(true);
    expect(re.source.indexOf('=>')).toBeLessThan(re.source.indexOf('<>'));
    expect(re.source.indexOf('=>')).toBeLessThan(re.source.indexOf('>='));
  });
});
