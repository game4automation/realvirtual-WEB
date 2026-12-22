import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { validateReleaseGates } from '../scripts/gen-release-gates.mjs';
const current = JSON.parse(readFileSync('release-gates.json', 'utf8'));
it('releases parametric.shapeOps as beta (Thomas 2026-12-14)', async () => {
  const { releasedGateIds } = await import('../scripts/lib/rv-release-gates.mjs');
  const id = 'parametric.shapeOps';
  expect(current.gates[id].stage).toBe('beta');
  expect(releasedGateIds(current, 'dev')).toContain(id);
  expect(releasedGateIds(current, 'beta')).toContain(id);
  expect(releasedGateIds(current, 'customer')).toContain(id);
});
it('validates the public release gate file', () => expect(validateReleaseGates(current)).toBe(current));
it('checks creation and promotions against origin/main', context => {
  let previous;
  try { previous = execFileSync('git', ['show', 'origin/main:release-gates.json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch { console.warn('Skipping predecessor guard: git or origin/main:release-gates.json is unavailable'); context.skip(); return; }
  expect(validateReleaseGates(current, JSON.parse(previous))).toBe(current);
});
it('accepts approved promotions and baseline; rejects missing approvals', () => {
  const data = { version: 1, baseline: [] as string[], gates: { 'robot.tool': { stage: 'beta', since: '2026-11-27', approvedBy: 'thomas' } }, transitions: [{ id: 'robot.tool', from: 'development', to: 'beta', date: '2026-11-27', approvedBy: 'thomas' }] };
  const before = { gates: { 'robot.tool': { stage: 'development' } } };
  expect(() => validateReleaseGates(data, before)).not.toThrow();
  expect(() => validateReleaseGates({ ...data, transitions: [{ ...data.transitions[0], approvedBy: undefined }] })).toThrow();
  expect(() => validateReleaseGates({ ...data, gates: { 'robot.tool': { ...data.gates['robot.tool'], approvedBy: undefined } } })).toThrow();
  expect(() => validateReleaseGates({ ...data, baseline: ['robot.tool'], transitions: [] })).not.toThrow();
  expect(() => validateReleaseGates({ ...data, transitions: [] }, { gates: {} })).toThrow();
});
it('records a Private feature registration promotion as a kind "registration" transition', () => {
  const base = { version: 1, baseline: [] as string[], gates: {} };
  const step = (from: string, to: string) => ({ kind: 'registration', id: 'collision-kernel', from, to, date: '2026-11-28', approvedBy: 'thomas' });
  // Thomas 28.11.: development -> stable as two single steps on the same day.
  expect(() => validateReleaseGates({ ...base, transitions: [step('development', 'beta'), step('beta', 'stable')] })).not.toThrow();
  expect(() => validateReleaseGates({ ...base, transitions: [step('development', 'stable')] })).toThrow();
  expect(() => validateReleaseGates({ ...base, transitions: [{ ...step('development', 'beta'), approvedBy: 'someone' }] })).toThrow();
  // Without the kind an unknown id stays invalid, and a registration id has no dot.
  expect(() => validateReleaseGates({ ...base, transitions: [{ ...step('development', 'beta'), kind: undefined }] })).toThrow();
  expect(() => validateReleaseGates({ ...base, transitions: [{ ...step('development', 'beta'), id: 'robot.tool' }] })).toThrow();
});
it.each([{}, { version: 2, baseline: [], gates: {}, transitions: [] }, { version: 1, baseline: [], gates: { bad: { stage: 'development' } }, transitions: [] }])('rejects malformed schema', data => expect(() => validateReleaseGates(data)).toThrow());

it('accepts the camelCase gate ids used by the robotics and model settings surfaces', () => {
  expect(() => validateReleaseGates({ version: 1, baseline: [], transitions: [], gates: {
    'robot.toolSocket': { stage: 'development', since: '2026-11-27' },
    'modelSettings.topNode': { stage: 'development', since: '2026-11-27' },
  } })).not.toThrow();
});

it('plan-2572: maintenance.authoringTools is beta since 12.12. (Thomas, 6.11.1) and released to every audience', async () => {
  expect(current.gates['maintenance.authoringTools']).toMatchObject({ stage: 'beta', approvedBy: 'thomas' });
  const { releasedGateIds } = await import('../scripts/lib/rv-release-gates.mjs');
  expect(releasedGateIds(current, 'customer')).toContain('maintenance.authoringTools');
  expect(releasedGateIds(current, 'dev')).toContain('maintenance.authoringTools');
  // The code names the same id (one constant for parser, schema and runtime).
  const { MAINTENANCE_AUTHORING_GATE } = await import('../src/core/engine/rv-maintenance-components');
  expect(MAINTENANCE_AUTHORING_GATE).toBe('maintenance.authoringTools');
});

it.each(['hosting.partnerInit', 'hosting.unpublish', 'hosting.partnerPurge', 'share.receiverChoice', 'share.largeEnvelope'])('keeps %s in development outside baseline', async id => {
  const { releasedGateIds } = await import('../scripts/lib/rv-release-gates.mjs');
  expect(current.baseline).not.toContain(id);
  expect(current.gates[id].stage).toBe('development');
  for (const audience of ['dev', 'beta']) expect(releasedGateIds(current, audience)).toContain(id);
  for (const audience of ['customer', 'community', 'demo']) expect(releasedGateIds(current, audience)).not.toContain(id);
});
