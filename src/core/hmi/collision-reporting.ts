// SPDX-License-Identifier: AGPL-3.0-only

/** Problems and log reporting for latched collisions; loaded with the collision feature. */
import { getCollisionAlertSnapshot, subscribeCollisionAlert } from './collision-alert-store';
import { clearProblemsOfCode, clearProblemsWhere, reportProblem } from './problems-store';
import { debugWarn } from '../engine/rv-debug';

/** Install once per collision feature; the manager releases it on viewer teardown. */
export function installCollisionReporting(): () => void {
  let previous = new Set<string>();
  const sync = () => {
    const pairs = getCollisionAlertSnapshot().pairs;
    const current = new Set<string>();
    for (const pair of pairs) {
      // Body order is presentation only: keep one identity even if a rebuild swaps it.
      const id = 'collision:' + JSON.stringify(pair.aKey < pair.bKey
        ? [pair.aKey, pair.bKey] : [pair.bKey, pair.aKey]);
      if (current.has(id)) continue;
      current.add(id);
      reportProblem({
        id,
        severity: 'warning',
        code: 'collision-detected',
        title: `Collision: ${pair.aPath} (${pair.aRole}) with ${pair.bPath} (${pair.bRole})`,
        detail: 'Acknowledge the collision card or reset the collisions to clear it (commands: collision.status for details, collision.reset to clear).',
        nodePath: pair.aKey,
      });
      if (!previous.has(id)) debugWarn('sensor', `Collision detected: ${pair.aKey} with ${pair.bKey}`);
    }
    clearProblemsWhere(entry => entry.code === 'collision-detected' && !current.has(entry.id));
    previous = current;
  };
  const unsubscribe = subscribeCollisionAlert(sync);
  sync();
  return () => {
    unsubscribe();
    previous.clear();
    clearProblemsOfCode('collision-detected');
  };
}
