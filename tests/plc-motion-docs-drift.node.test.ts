// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2379 Phase 4 — drift guard of the PLCopen motion block lists; plan-2380 Phase 4 adds the transition
 * (blending) ports of both move blocks and the values of `MC_TRANSITION_VELOCITY` / `MC_TRANSITION_MODE`.
 *
 * `MOTION_FB_SIGNATURES` (the compiler's source of truth) must agree with the
 * editor list `ST_MOTION_FB_NAMES`, the MCP help guide, the programming
 * reference, the private binding table and the user docs page, and every
 * emitted `MOTION_ERROR` code must have a row in each error table. Every ST
 * example that calls an `MC_*` block in those docs must compile.
 *
 * The user docs page lives in the Unity project's `Documentation/web`, which a
 * worktree or the public mirror does not contain: that part runs only where the
 * file is reachable (override: `RV_PLC_USER_DOC`) and is skipped otherwise.
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSt } from '@rv-private/plc/st-compiler';
import { MOTION_FB_SIGNATURES, MOTION_PREDEFINED_ENUMS } from '@rv-private/plc/st-compiler/st-types';
import { MOTION_ERROR, MOTION_BLEND_CAPPED_CODE, MOTION_BLEND_REJECTED_CODE } from '@rv-private/plc/rv-motion-kernel';
import { ST_MOTION_FB_NAMES, ST_MOTION_COMPLETIONS, ST_ENUM_COMPLETIONS } from '@rv-private/plugins/plc/st-monarch';
import { MU_FUNCTIONS } from '@rv-private/plc/st-compiler/st-builtins-mu-data';
import { JSON_FUNCTIONS, JSON_NOT_PORTABLE } from '@rv-private/plc/st-compiler/st-json-type';
import { McpHelpTool } from '../src/plugins/mcp-bridge/rv-mcp-help-tool';

const WEB = resolve(fileURLToPath(import.meta.url), '../..');
const read = (path: string): string => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
const PRIVATE_DOC = resolve(WEB, '../realvirtual-WebViewer-Private~/doc-virtual-plc.md');
const USER_DOC = process.env.RV_PLC_USER_DOC
  ?? resolve(WEB, '../../Documentation/web/src/content/docs/components/virtual-plc/plcopen-motion.md');

const docs: { name: string; path: string; text: string; errorRows: boolean }[] = [
  { name: 'help/plc.md', path: resolve(WEB, 'src/plugins/mcp-bridge/help/plc.md'), text: '', errorRows: false },
  { name: 'doc-plc-programming.md', path: resolve(WEB, 'doc-plc-programming.md'), text: '', errorRows: true },
  { name: 'doc-virtual-plc.md', path: PRIVATE_DOC, text: '', errorRows: true },
  { name: 'plcopen-motion.md (user docs)', path: USER_DOC, text: '', errorRows: true },
].filter(doc => existsSync(doc.path));
for (const doc of docs) doc.text = read(doc.path);

const hex = (code: number) => `16#${code.toString(16).toUpperCase()}`;
const blockNames = Object.keys(MOTION_FB_SIGNATURES);
const mention = (text: string, name: string) => new RegExp(`\\b${name}\\b`, 'i').test(text);

describe('PLCopen motion block lists (plan-2379 P4)', () => {
  it('ST_MOTION_FB_NAMES lists exactly the blocks of MOTION_FB_SIGNATURES', () => {
    expect(ST_MOTION_FB_NAMES.map(name => name.toUpperCase()).sort()).toEqual([...blockNames].sort());
    expect(new Set(ST_MOTION_FB_NAMES).size).toBe(ST_MOTION_FB_NAMES.length);
  });

  it('has a completion for every block', () => {
    expect(ST_MOTION_COMPLETIONS.map(item => item.label.toUpperCase()).sort()).toEqual([...blockNames].sort());
  });

  it('the docs set under test is not empty', () => {
    expect(docs.map(doc => doc.name)).toEqual(expect.arrayContaining(['help/plc.md', 'doc-plc-programming.md']));
  });

  for (const doc of docs) {
    it(`${doc.name} names every block`, () => {
      const missing = ST_MOTION_FB_NAMES.filter(name => !mention(doc.text, name));
      expect(missing).toEqual([]);
    });
  }

  it('the reference states the number of MC blocks', () => {
    const reference = docs.find(doc => doc.name === 'doc-plc-programming.md')!;
    expect(reference.text).toContain(`${blockNames.length} MC FBs`);
    const binding = docs.find(doc => doc.name === 'doc-virtual-plc.md');
    if (binding) {
      const words = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
        // plan-2669: MC_TrackFrame is the twenty-first signature in the exact inventory.
        'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty', 'twenty-one'];
      expect(binding.text).toContain(`all ${words[blockNames.length]} signatures`);
    }
  });

  const codes = Object.entries(MOTION_ERROR).filter(([, value]) => value >= 0x8001);
  for (const doc of docs.filter(d => d.errorRows)) {
    it(`${doc.name} has an ErrorID row for every code`, () => {
      const missing = codes.filter(([, value]) => !doc.text.includes(hex(value))).map(([name]) => name);
      expect(missing).toEqual([]);
    });
  }

  it('the lowest and highest documented code match the code', () => {
    const values = codes.map(([, value]) => value);
    expect(Math.min(...values)).toBe(0x8001);
    expect(Math.max(...values)).toBe(0x802b); // plan-2807: TCP_NO_TOOL ends the inventory (after plan-2711 Block B CONFIGURATION_CHANGE_FRAME 0x8027).
  });

  for (const doc of docs) {
    it(`${doc.name}: every ST example with MC blocks compiles`, () => {
      const fences = [...doc.text.matchAll(/```(?:iecst|pascal|st)\n([\s\S]*?)```/g)].map(match => match[1]);
      const programs = fences.filter(code => /\bPROGRAM\b/i.test(code) && /\bMC_[A-Za-z]+/.test(code));
      if (doc.name !== 'help/plc.md' && doc.name !== 'doc-virtual-plc.md') expect(programs.length).toBeGreaterThanOrEqual(2);
      for (const source of programs) {
        const result = compileSt(source);
        expect(result.diagnostics.filter(d => d.severity === 'error'), source).toEqual([]);
      }
    });
  }
});

/** plan-2380 Phase 4: the transition inputs of the two move blocks and the two enums behind them. */
describe('PLCopen motion transition ports (plan-2380 P4)', () => {
  const moveBlocks = ['MC_MOVELINEARABSOLUTE', 'MC_MOVEDIRECTABSOLUTE'];
  const ports = ['TransitionVelocity', 'TransitionMode', 'TransitionParameter'];
  const enums = MOTION_PREDEFINED_ENUMS.filter(e => e.name === 'MC_TRANSITION_VELOCITY' || e.name === 'MC_TRANSITION_MODE');

  it('both move blocks carry the three transition ports with their types', () => {
    for (const block of moveBlocks) {
      expect(MOTION_FB_SIGNATURES[block].inputs).toMatchObject({
        TransitionVelocity: 'INT', TransitionMode: 'INT', TransitionParameter: 'ARRAY[0..3] OF LREAL',
      });
    }
  });

  it('no other block carries a transition port', () => {
    for (const [name, signature] of Object.entries(MOTION_FB_SIGNATURES)) {
      if (moveBlocks.includes(name)) continue;
      expect(Object.keys(signature.inputs).filter(port => ports.includes(port)), name).toEqual([]);
    }
  });

  it('the code completion of both move blocks inserts the three ports', () => {
    for (const block of moveBlocks) {
      const completion = ST_MOTION_COMPLETIONS.find(item => item.label.toUpperCase() === block)!;
      for (const port of ports) expect(completion.insertText, `${block}.${port}`).toContain(`${port} :=`);
    }
  });

  it('both enums exist with every member, in the editor list too', () => {
    expect(enums.map(e => e.name).sort()).toEqual(['MC_TRANSITION_MODE', 'MC_TRANSITION_VELOCITY']);
    const labels = new Set(ST_ENUM_COMPLETIONS.map(item => item.label));
    for (const e of enums) {
      expect(labels.has(e.name), e.name).toBe(true);
      for (const member of Object.keys(e.members)) expect(labels.has(`${e.name}.${member}`), `${e.name}.${member}`).toBe(true);
    }
  });

  for (const doc of docs) {
    it(`${doc.name} names the transition ports, both enums and every member`, () => {
      const missing = [
        ...ports.filter(port => !mention(doc.text, port)),
        ...enums.flatMap(e => [e.name, ...Object.keys(e.members)].filter(name => !mention(doc.text, name))),
      ];
      expect(missing).toEqual([]);
    });

    it(`${doc.name} names both Problems hints of blending`, () => {
      expect(doc.text).toContain(MOTION_BLEND_CAPPED_CODE);
      expect(doc.text).toContain(MOTION_BLEND_REJECTED_CODE);
    });

    it(`${doc.name} states only member values that match the enums`, () => {
      const values = new Map(enums.flatMap(e => Object.entries(e.members)));
      const wrong = [...doc.text.matchAll(/`(mc(?:TV|TM)\w+)`\s+(\d)\b/g)]
        .filter(match => values.get(match[1]) !== Number(match[2])).map(match => match[0]);
      expect(wrong).toEqual([]);
    });
  }

  it('the full reference tables state the value of every member', () => {
    for (const name of ['doc-plc-programming.md', 'doc-virtual-plc.md']) {
      const doc = docs.find(d => d.name === name);
      if (!doc) continue;
      const missing = enums.flatMap(e => Object.entries(e.members))
        .filter(([member, value]) => !new RegExp('`' + member + '`\\s+' + value + '\\b').test(doc.text)).map(([member]) => member);
      expect(missing, name).toEqual([]);
    }
  });
});

/** plan-2397 Phase 3: external axis mode documentation and a compilable seven-value example. */
describe('PLCopen motion external axis docs (plan-2397 P3)', () => {
  it('every available doc names the external axis enum and input', () => {
    for (const doc of docs) {
      expect(mention(doc.text, 'MC_EXTERNAL_AXIS_MODE'), doc.name).toBe(true);
      expect(mention(doc.text, 'ExternalAxisMode'), doc.name).toBe(true);
    }
  });

  it('the programming reference has a compilable seven-value motion example', () => {
    const reference = docs.find(doc => doc.name === 'doc-plc-programming.md')!;
    const programs = [...reference.text.matchAll(/```iecst\n([\s\S]*?)```/g)]
      .map(match => match[1])
      .filter(source => /\bPROGRAM\b/i.test(source) && /\bMC_Move(?:Direct|Linear)Absolute\b/i.test(source)
        && /ARRAY\s*\[0\.\.6\]\s+OF\s+LREAL/i.test(source));
    expect(programs.length).toBeGreaterThanOrEqual(1);
    for (const source of programs) {
      expect(compileSt(source).diagnostics.filter(d => d.severity === 'error'), source).toEqual([]);
    }
  });
});

/** C11 (2026-11-20): the guide's "ST that runs in DES" section says what the DES check really does. */
describe('help/plc.md: ST that runs in DES', () => {
  const guide = docs.find(doc => doc.name === 'help/plc.md')!.text;
  const section = guide.slice(guide.indexOf('## ST that runs in DES'), guide.indexOf('## Chain status'));
  const program = (body: string): string => `PROGRAM P\nVAR\n  Fill : INT;\n  n : INT;\n  q : BOOL;\nEND_VAR\n${body}\nEND_PROGRAM\n`;
  const rules = (body: string): string[] => {
    const result = compileSt(program(body));
    expect(result.diagnostics.filter(d => d.severity === 'error'), body).toEqual([]);
    return result.program!.desFindings.map(f => f.rule);
  };

  it('stands before the language reference and names the problem code', () => {
    expect(section.length).toBeGreaterThan(200);
    expect(guide.indexOf('## ST that runs in DES')).toBeLessThan(guide.indexOf('## Language'));
    expect(section).toContain('des-plc-not-event-suitable');
  });

  it('has a table row for every rule of the check, with the right blocking flag', () => {
    const blocking: Record<string, string> = { D1: 'yes', D2: 'yes', D3: 'hint', D4: 'hint', D5: 'yes', D6: 'yes', D7: 'hint' };
    for (const [rule, flag] of Object.entries(blocking)) {
      expect(section, rule).toMatch(new RegExp(`^\| ${rule} \| ${flag} \|`, 'm'));
    }
  });

  it('the examples it calls D1 are D1, and its pragma example is suppressed only by the pragma', () => {
    expect(rules('n := n + 1;')).toContain('D1');
    expect(rules('q := NOT q;')).toContain('D1');
    const examples = [...section.matchAll(/`([^`\n]*\(\* @des: allow \*\)[^`\n]*)`/g)].map(m => m[1])
      .filter(code => code.trim() !== '(* @des: allow *)');
    expect(examples).toHaveLength(1);
    expect(rules(examples[0])).not.toContain('D1');
    expect(rules(examples[0].replace('(* @des: allow *)', ''))).toContain('D1');
  });
});

/** C12 (2026-11-20): the conveyor-signal example of the guide binds what it says it binds. */
describe('help/plc.md: binding a conveyor signal with the @signal pragma', () => {
  it('the example compiles and binds the scoped Flow signals', () => {
    const guide = docs.find(doc => doc.name === 'help/plc.md')!.text;
    const fences = [...guide.matchAll(/```iecst\n([\s\S]*?)```/g)].map(match => match[1]).filter(code => code.includes('@signal:'));
    expect(fences).toHaveLength(1);
    const result = compileSt(`PROGRAM P\n${fences[0]}Run3 := Count3 < 5;\nEND_PROGRAM\n`);
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const bound = Object.fromEntries(result.program!.externals.map(e => [e.name, e.signalName]));
    expect(bound).toEqual({ Run3: 'Einlauf_3.Flow.Run', Count3: 'Einlauf_3.Flow.PartCount' });
  });
});

const iecstPrograms = (text: string): string[] =>
  [...text.matchAll(/```iecst\n([\s\S]*?)```/g)].map(match => match[1]).filter(code => /\bPROGRAM\b/i.test(code));

/** plan-2476 Phase 6: the MU_* functions in help/plc.md agree with the compiler, and the example runs in DES. */
describe('help/plc.md: MU data from ST (plan-2476)', () => {
  const guide = docs.find(doc => doc.name === 'help/plc.md')!.text;

  it('names every MU_* function of the compiler', () => {
    expect(Object.keys(MU_FUNCTIONS).filter(name => !mention(guide, name))).toEqual([]);
  });

  it('its MU_* example compiles and is DES-ready without any finding (it reads its id from a signal)', () => {
    const examples = iecstPrograms(guide).filter(code => /\bMU_[A-Z_]+\(/.test(code));
    expect(examples).toHaveLength(1);
    const result = compileSt(examples[0]);
    expect(result.diagnostics.filter(d => d.severity === 'error'), examples[0]).toEqual([]);
    expect(result.program!.desFindings).toEqual([]);
  });

  it('points to the separate dialect topic for the JSON type', () => {
    expect(guide).toContain('web_help("plc-dialect")');
    expect(guide).toContain('not portable to CODESYS/TwinCAT');
  });
});

/** plan-2476 Phase 6: the separate help topic of the JSON type says what the compiler does. */
describe('help/plc-dialect.md: the realvirtual JSON type (plan-2476)', () => {
  const file = resolve(WEB, 'src/plugins/mcp-bridge/help/plc-dialect.md');
  const guide = read(file);
  const compile = (body: string, decls = 'j : JSON := \'{"items":[]}\';\n  ok : BOOL;') =>
    compileSt(`PROGRAM P\nVAR\n  ${decls}\nEND_VAR\n${body}\nEND_PROGRAM\n`).diagnostics.filter(d => d.severity === 'error');

  it('is registered as web_help topic plc-dialect and served verbatim', async () => {
    const help = new McpHelpTool();
    expect(JSON.parse(await help.webHelp('')).topics).toHaveProperty('plc-dialect');
    const served = JSON.parse(await help.webHelp('plc-dialect'));
    expect(served.topic).toBe('plc-dialect');
    expect(served.guide.replace(/\r\n/g, '\n')).toBe(guide);
  });

  it('states the portability hint of the compiler, the agent rule and that there is no switch', () => {
    expect(guide).toContain('not portable to CODESYS/TwinCAT');
    expect(guide).toContain(JSON_NOT_PORTABLE);
    expect(guide).toMatch(/Use `JSON` only when the user asks for it, or when the task really needs dynamic data/);
    expect(guide).toContain('There is no dialect switch');
    expect(guide).not.toContain('PLCProgram.Dialect');
  });

  it('names every JSON_* function and MU_READ / MU_WRITE', () => {
    expect([...Object.keys(JSON_FUNCTIONS), 'MU_READ', 'MU_WRITE'].filter(name => !mention(guide, name))).toEqual([]);
  });

  it('every example compiles and each JSON declaration carries the portability hint', () => {
    const programs = iecstPrograms(guide);
    expect(programs.length).toBeGreaterThanOrEqual(1);
    for (const source of programs) {
      const result = compileSt(source);
      expect(result.diagnostics.filter(d => d.severity === 'error'), source).toEqual([]);
      const declarations = [...source.matchAll(/:\s*JSON\b/g)].length;
      expect(result.diagnostics.filter(d => d.severity === 'info' && d.message === JSON_NOT_PORTABLE)).toHaveLength(declarations);
    }
  });

  it('keyword keys only as strings, mutations only as expressions, no JSON globals - as the guide says', () => {
    expect(guide).toContain("j['to']");
    expect(compile("j['to'] := 1;")).toEqual([]);
    expect(compile('j.to := 1;')).not.toEqual([]);
    expect(guide).toContain('ok := JSON_APPEND(j.items, 7);');
    expect(compile('ok := JSON_APPEND(j.items, 7);')).toEqual([]);
    expect(compile('JSON_APPEND(j.items, 7);')).not.toEqual([]);
    expect(guide).toContain('`VAR_GLOBAL` with type `JSON`');
    expect(compileSt('VAR_GLOBAL\n  g : JSON;\nEND_VAR\nPROGRAM P\nVAR\n  x : INT;\nEND_VAR\nx := 1;\nEND_PROGRAM\n')
      .diagnostics.filter(d => d.severity === 'error')).not.toEqual([]);
  });
});
