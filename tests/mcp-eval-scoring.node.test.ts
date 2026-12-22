// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2471 Phase 0: scoring logic of the MCP tool-choice eval (scripts/mcp-eval). Pure functions, no model calls.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { aggregate, callMatches, firstActionCall, isHelpFirst, scoreRun, validateCall, validateValue, type EvalTool } from '../scripts/mcp-eval/scoring.mjs';

const tools: EvalTool[] = [
  { name: 'web_camera', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['orbit', 'view'] }, yawDeg: { type: 'number' } }, required: ['action'] } },
  { name: 'web_query', inputSchema: { type: 'object', properties: { command: { type: 'string' }, args: { type: 'string' } }, required: ['command'] } },
  { name: 'web_help', inputSchema: { type: 'object', properties: { topic: { type: 'string' } } } },
];

describe('mcp-eval scoring', () => {
  it('matches tool and required argument values', () => {
    const e = [{ tool: 'web_camera', match: { action: 'orbit' } }];
    expect(callMatches({ tool: 'web_camera', arguments: { action: 'orbit', yawDeg: 45 } }, e)).toBe(true);
    expect(callMatches({ tool: 'web_camera', arguments: { action: 'view' } }, e)).toBe(false);
    expect(callMatches({ tool: 'web_query', arguments: { action: 'orbit' } }, e)).toBe(false);
    expect(callMatches(null, e)).toBe(false);
  });

  it('treats an array match value as any-of and compares scalars by string', () => {
    const e = [{ tool: 'web_query', match: { command: ['component.get', 'component.getAll'] } }];
    expect(callMatches({ tool: 'web_query', arguments: { command: 'component.getAll' } }, e)).toBe(true);
    expect(callMatches({ tool: 'web_query', arguments: { command: 'node.find' } }, e)).toBe(false);
    expect(callMatches({ tool: 'web_camera', arguments: { yawDeg: '45' } }, [{ tool: 'web_camera', match: { yawDeg: 45 } }])).toBe(true);
  });

  it('accepts any entry of the expectation list and a tool-only entry ignores arguments', () => {
    const e = [{ tool: 'web_node_find' }, { tool: 'web_query', match: { command: 'node.find' } }];
    expect(callMatches({ tool: 'web_node_find', arguments: { term: 'x' } }, e)).toBe(true);
    expect(callMatches({ tool: 'web_query', arguments: { command: 'node.find' } }, e)).toBe(true);
    expect(callMatches({ tool: 'web_query', arguments: { command: 'node.tree' } }, e)).toBe(false);
  });

  it('matchArgs reads the JSON string args', () => {
    const e = [{ tool: 'web_query', matchArgs: { type: 'Sensor' } }];
    expect(callMatches({ tool: 'web_query', arguments: { command: 'component.list', args: '{"type":"Sensor"}' } }, e)).toBe(true);
    expect(callMatches({ tool: 'web_query', arguments: { command: 'component.list', args: '{"type":"Drive"}' } }, e)).toBe(false);
    expect(callMatches({ tool: 'web_query', arguments: { command: 'component.list', args: 'not json' } }, e)).toBe(false);
  });

  it('web_help first is no hit but counts as helpFirst; the first action call is scored', () => {
    const calls = [{ tool: 'web_help', arguments: { topic: 'camera' } }, { tool: 'web_camera', arguments: { action: 'orbit' } }];
    expect(isHelpFirst(calls)).toBe(true);
    expect(firstActionCall(calls)?.tool).toBe('web_camera');
    const r = scoreRun({ calls, expect: [{ tool: 'web_camera', match: { action: 'orbit' } }], tools });
    expect(r.helpFirst).toBe(true);
    expect(r.hit).toBe(true);
    expect(isHelpFirst([calls[1]])).toBe(false);
    const onlyHelp = scoreRun({ calls: [calls[0]], expect: [{ tool: 'web_camera' }], tools });
    expect(onlyHelp.hit).toBe(false);
    expect(onlyHelp.noCall).toBe(true);
  });

  it('a wrong first call is a miss even when a later call is right (anyHit)', () => {
    const calls = [{ tool: 'web_query', arguments: { command: 'node.tree' } }, { tool: 'web_camera', arguments: { action: 'orbit' } }];
    const r = scoreRun({ calls, expect: [{ tool: 'web_camera' }], tools });
    expect(r.hit).toBe(false);
    expect(r.anyHit).toBe(true);
    expect(r.callCount).toBe(2);
  });

  it('validates arguments against the snapshot schema', () => {
    expect(validateCall({ tool: 'web_camera', arguments: { action: 'orbit', yawDeg: 45 } }, tools).valid).toBe(true);
    expect(validateCall({ tool: 'web_camera', arguments: { yawDeg: 45 } }, tools).errors).toContain('$.action: required');
    expect(validateCall({ tool: 'web_camera', arguments: { action: 'spin' } }, tools).valid).toBe(false);
    expect(validateCall({ tool: 'web_camera', arguments: { action: 'orbit', yawDeg: 'x' } }, tools).valid).toBe(false);
    expect(validateCall({ tool: 'web_nope', arguments: {} }, tools).valid).toBe(false);
    expect(validateCall(null, tools).valid).toBe(false);
  });

  it('validateValue handles nested items, integer and additionalProperties:false', () => {
    const s = { type: 'object', properties: { ops: { type: 'array', items: { type: 'object', required: ['op'], properties: { op: { type: 'string' } } } }, n: { type: 'integer' } }, additionalProperties: false };
    expect(validateValue({ ops: [{ op: 'add' }], n: 2 }, s)).toEqual([]);
    expect(validateValue({ ops: [{}], n: 1.5 }, s).length).toBe(2);
    expect(validateValue({ extra: 1 }, s)).toEqual(['$.extra: unknown property']);
  });

  it('aggregates hit rate per model, spread over runs and per task', () => {
    const base = { anyHit: false, schemaValid: true, helpFirst: false, noCall: false, callCount: 1, firstTurnInputTokens: 100, costUsd: 0.1 };
    const rows = [
      { ...base, model: 'm', taskId: 'a', run: 1, hit: true }, { ...base, model: 'm', taskId: 'b', run: 1, hit: false },
      { ...base, model: 'm', taskId: 'a', run: 2, hit: true }, { ...base, model: 'm', taskId: 'b', run: 2, hit: true },
      { ...base, model: 'm', taskId: 'a', run: 3, hit: true, error: 'timeout' },
    ];
    const g = aggregate(rows);
    expect(g.perModel.m.n).toBe(4);
    expect(g.perModel.m.errors).toBe(1);
    expect(g.perModel.m.hitRate).toBeCloseTo(0.75);
    expect(g.perModel.m.hitRateSd).toBeCloseTo(0.25);
    expect(g.perTask.find((t) => t.taskId === 'b')!.m).toBeCloseTo(0.5);
    expect(g.perModel.m.meanFirstTurnInputTokens).toBe(100);
  });

  it('the task fixture has 30 well-formed tasks without tool names in the prompt', () => {
    const doc = JSON.parse(readFileSync(resolve(__dirname, 'fixtures/mcp-eval/tasks.json'), 'utf8'));
    expect(doc.tasks).toHaveLength(30);
    const ids = new Set<string>();
    for (const t of doc.tasks) {
      expect(ids.has(t.id)).toBe(false);
      ids.add(t.id);
      expect(t.prompt).not.toMatch(/\bweb_[a-z_]+\b/);
      for (const k of ['expectBefore', 'expectAfter']) {
        expect(t[k].length).toBeGreaterThan(0);
        for (const e of t[k]) expect(typeof e.tool).toBe('string');
      }
    }
  });

  it('every before-expectation names a tool of the before snapshot', () => {
    const snap = JSON.parse(readFileSync(resolve(__dirname, 'fixtures/mcp-eval/tools-before.json'), 'utf8'));
    const names = new Set<string>(snap.tools.map((t: { name: string }) => t.name));
    const doc = JSON.parse(readFileSync(resolve(__dirname, 'fixtures/mcp-eval/tasks.json'), 'utf8'));
    for (const t of doc.tasks) for (const e of t.expectBefore) expect(names.has(e.tool), `${t.id}: ${e.tool}`).toBe(true);
  });
});
