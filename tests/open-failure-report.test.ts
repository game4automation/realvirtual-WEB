// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../src/core/hmi/problems-store', async original => {
  const actual = await original<typeof import('../src/core/hmi/problems-store')>();
  return { ...actual, reportProblem: vi.fn(actual.reportProblem) };
});
vi.mock('../src/core/hmi/instruction-store', async original => {
  const actual = await original<typeof import('../src/core/hmi/instruction-store')>();
  return { ...actual, showInstruction: vi.fn(actual.showInstruction) };
});

import { beginIntent, documentOpenContext } from '../src/core/engine/rv-document-open';
import { reportOpenFailure } from '../src/core/hmi/open-failure-report';
import * as problems from '../src/core/hmi/problems-store';
import * as instructions from '../src/core/hmi/instruction-store';

beforeEach(() => {
  problems.clearAllProblems(); instructions._resetStoreForTests();
  vi.mocked(problems.reportProblem).mockClear(); vi.mocked(instructions.showInstruction).mockClear();
});
afterEach(() => { problems.clearAllProblems(); instructions._resetStoreForTests(); });

it('two nested catches produce one Problem and one bottom toast with the same text', async () => {
  const context = documentOpenContext('Machine');
  const failure = { kind: 'document' as const, name: 'Machine', reason: new Error('invalid GLB') };
  try {
    try { throw failure.reason; }
    catch (error) { reportOpenFailure(context, { ...failure, reason: error }); throw error; }
  } catch (error) { reportOpenFailure({ ...context }, { ...failure, reason: error }); }
  expect(problems.reportProblem).toHaveBeenCalledTimes(1);
  expect(instructions.showInstruction).toHaveBeenCalledTimes(1);
  const problem = problems.getProblems()[0];
  expect(problem).toMatchObject({ code: 'open-failed', title: '"Machine" could not be opened', detail: 'invalid GLB' });
  expect(instructions.getInstructions()).toEqual([expect.objectContaining({
    text: `${problem.title}: ${problem.detail}`, style: 'toast',
    anchor: { kind: 'edge', edge: 'bottom' }, autoClearAfterMs: 8_000,
  })]);
});

it('a superseded failure after the winner succeeds creates no report', () => {
  const loser = documentOpenContext('loser');
  documentOpenContext('winner');
  reportOpenFailure(loser, { kind: 'document', name: 'loser', reason: 'late failure' });
  expect(problems.reportProblem).not.toHaveBeenCalled();
  expect(instructions.showInstruction).not.toHaveBeenCalled();
});

it('two failing current intents report once each while their later stale catches stay silent', () => {
  const first = documentOpenContext('first');
  const failure = { kind: 'document' as const, name: 'first', reason: 'failed' };
  reportOpenFailure(first, failure);
  const second = documentOpenContext('second');
  reportOpenFailure(first, failure);
  reportOpenFailure(second, { ...failure, name: 'second' });
  reportOpenFailure(second, { ...failure, name: 'second' });
  expect(problems.reportProblem).toHaveBeenCalledTimes(2);
  expect(instructions.showInstruction).toHaveBeenCalledTimes(2);
});

it('D8 uses the project failure code and project name', () => {
  const intent = beginIntent({ kind: 'project-switch', label: 'Factory' });
  reportOpenFailure(intent, { kind: 'project', name: 'Factory', reason: 'manifest unreadable' });
  reportOpenFailure({ openId: intent.id }, { kind: 'project', name: 'Factory', reason: 'manifest unreadable' });
  expect(problems.getProblems()).toEqual([expect.objectContaining({
    code: 'project-open-failed', title: 'Project "Factory" could not be opened', detail: 'manifest unreadable',
  })]);
  expect(problems.reportProblem).toHaveBeenCalledTimes(1);
  expect(instructions.showInstruction).toHaveBeenCalledTimes(1);
});
