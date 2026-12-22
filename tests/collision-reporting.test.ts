// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, describe, expect, it } from 'vitest';
import {
  __resetCollisionAlertStore, publishCollisionAlert, type CollisionPairView,
} from '../src/core/hmi/collision-alert-store';
import { installCollisionReporting } from '../src/core/hmi/collision-reporting';
import { getProblems, reportProblem, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { clearLogBuffer, queryLogs } from '../src/core/engine/rv-debug';
import { RVCollisionManager } from '../src/core/engine/rv-collision-manager';

const first: CollisionPairView = {
  aPath: 'Arm', aRole: 'Robot', aKey: 'Cell/Robot/Arm',
  bPath: 'Part', bRole: 'Workpiece', bKey: 'Cell/Station/Part', since: 1,
};
const second: CollisionPairView = {
  aPath: 'Tool', aRole: 'Tool', aKey: 'Cell/Robot/Tool',
  bPath: 'Fixture', bRole: 'Machine', bKey: 'Cell/Station/Fixture', since: 2,
};
const collisions = () => getProblems().filter(entry => entry.code === 'collision-detected');
const warnings = () => queryLogs({ level: 'warn', category: 'sensor' });
let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  __resetCollisionAlertStore();
  resetProblemsForTests();
  clearLogBuffer();
});

describe('collision reporting', () => {
  it('keeps warning entries in step with published pairs and preserves the remaining id', () => {
    reportProblem({ id: 'other', code: 'other', severity: 'info', title: 'Other', detail: 'Unrelated finding' });
    dispose = installCollisionReporting();
    publishCollisionAlert([first, second]);
    expect(collisions()).toHaveLength(2);
    expect(collisions()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'collision-detected', severity: 'warning', nodePath: first.aKey,
        title: 'Collision: Arm (Robot) with Part (Workpiece)',
      }),
      expect.objectContaining({
        code: 'collision-detected', severity: 'warning', nodePath: second.aKey,
        title: 'Collision: Tool (Tool) with Fixture (Machine)',
      }),
    ]));
    const remaining = collisions().find(entry => entry.nodePath === second.aKey)!;
    const gone = collisions().find(entry => entry.nodePath === first.aKey)!;
    publishCollisionAlert([second]);
    expect(collisions()).toHaveLength(1);
    expect(collisions()[0].id).toBe(remaining.id);
    expect(collisions()[0]).toBe(remaining);
    expect(getProblems().some(entry => entry.id === gone.id)).toBe(false);
    publishCollisionAlert([]);
    expect(collisions()).toEqual([]);
    expect(getProblems().map(entry => entry.id)).toEqual(['other']);
  });

  it('clears entries and unsubscribes on dispose', () => {
    dispose = installCollisionReporting();
    publishCollisionAlert([first]);
    expect(collisions()).toHaveLength(1);
    dispose();
    expect(collisions()).toEqual([]);
    clearLogBuffer();
    publishCollisionAlert([first, second]);
    expect(collisions()).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it('logs one warning per newly latched pair, with no logs on shrink or repeated sets', () => {
    dispose = installCollisionReporting();
    publishCollisionAlert([first]);
    expect(warnings().map(entry => entry.message)).toEqual([
      'Collision detected: Cell/Robot/Arm with Cell/Station/Part',
    ]);
    expect(warnings()[0]).toMatchObject({ level: 'warn', category: 'sensor' });
    publishCollisionAlert([first, second]);
    expect(warnings().map(entry => entry.message)).toEqual([
      'Collision detected: Cell/Robot/Arm with Cell/Station/Part',
      'Collision detected: Cell/Robot/Tool with Cell/Station/Fixture',
    ]);
    publishCollisionAlert([second, { ...first }]);
    publishCollisionAlert([second]);
    publishCollisionAlert([{ ...second }]);
    publishCollisionAlert([]);
    expect(warnings()).toHaveLength(2);
    publishCollisionAlert([first]);
    expect(warnings()).toHaveLength(3);
  });

  it('recognizes a new pair even when it replaces another without increasing the count', () => {
    dispose = installCollisionReporting();
    publishCollisionAlert([first]);
    clearLogBuffer();
    publishCollisionAlert([second]);
    expect(warnings().map(entry => entry.message)).toEqual([
      'Collision detected: Cell/Robot/Tool with Cell/Station/Fixture',
    ]);
  });

  it('uses the same pair identity when presentation order swaps', () => {
    dispose = installCollisionReporting();
    publishCollisionAlert([first]);
    const id = collisions()[0].id;
    publishCollisionAlert([{
      aPath: first.bPath, aRole: first.bRole, aKey: first.bKey,
      bPath: first.aPath, bRole: first.aRole, bKey: first.aKey, since: first.since,
    }]);
    expect(collisions()).toHaveLength(1);
    expect(collisions()[0].id).toBe(id);
    expect(warnings()).toHaveLength(1);
  });

  it('reports the current snapshot on installation', () => {
    publishCollisionAlert([first]);
    dispose = installCollisionReporting();
    expect(collisions()).toHaveLength(1);
    expect(warnings()).toHaveLength(1);
  });

  it('survives model clear and unsubscribes when the owning manager is disposed', () => {
    const manager = new RVCollisionManager(installCollisionReporting());
    dispose = () => manager.dispose();
    publishCollisionAlert([first]);
    manager.clear();
    expect(collisions()).toEqual([]);
    publishCollisionAlert([second]);
    expect(collisions()).toHaveLength(1);
    manager.dispose();
    expect(collisions()).toEqual([]);
    clearLogBuffer();
    publishCollisionAlert([first]);
    expect(collisions()).toEqual([]);
    expect(warnings()).toEqual([]);
  });
});
