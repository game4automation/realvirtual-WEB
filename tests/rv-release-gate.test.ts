import { afterEach, expect, it, vi } from 'vitest';
import { releasedGateIds } from '../scripts/lib/rv-release-gates.mjs';
import { isReleased } from '../src/core/rv-release-gate';
afterEach(() => vi.unstubAllGlobals());
const data = { version: 1, baseline: ['robot.beta', 'robot.stable'], gates: {
 'robot.new': { stage: 'development' },
 'robot.beta': { stage: 'beta', since: '2026-11-27', approvedBy: 'thomas' },
 'robot.stable': { stage: 'stable', since: '2026-11-27', approvedBy: 'vincent' },
}, transitions: [] };
it.each(['customer', 'community', 'demo', 'beta', 'dev'])('releases the right stages for %s', audience => {
 vi.stubGlobal('__RV_RELEASED_GATES__', releasedGateIds(data, audience));
 vi.stubGlobal('__RV_KNOWN_GATES__', Object.keys(data.gates));
 expect(isReleased('robot.new')).toBe(['beta', 'dev'].includes(audience));
 expect(isReleased('robot.beta')).toBe(true);
 expect(isReleased('robot.stable')).toBe(true);
 expect(isReleased('unknown.gate')).toBe(false);
});
it('promotes on the next customer build without any private tree', () => {
 const promoted = { ...data, gates: { ...data.gates, 'robot.new': { stage: 'beta', since: '2026-11-27', approvedBy: 'thomas' } }, transitions: [{ id: 'robot.new', from: 'development', to: 'beta', date: '2026-11-27', approvedBy: 'thomas' }] };
 vi.stubGlobal('__RV_RELEASED_GATES__', releasedGateIds(promoted, 'customer'));
 expect(isReleased('robot.new')).toBe(true);
});
