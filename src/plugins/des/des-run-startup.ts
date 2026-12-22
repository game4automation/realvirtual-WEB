// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { DESRunner } from './des-runner';
import type { DESManager, IDESComponent } from './rv-des-manager';
import { isRunReleased } from './rv-des-run-guard';
import { clearProblem, reportProblem } from '../../core/hmi/problems-store';

/** Re-arm ALL retained slots in registration order, including plugin-owned components.
 * Keep entity ids stable: reset's owner work may already address these slots.
 * attachManager is the fresh-registration RNG/statistics path; never clear the queue.
 */
export function rearmRunComponents(manager: DESManager): void {
  for (let entityId = 0; entityId < manager.componentCount; entityId++) {
    const component = manager.getComponentByEntityId(entityId)!;
    component.entityId = entityId;
    component.attachManager(manager);
  }
}

/** Only append new binding members; retained ones were re-armed before setup. */
export function registerRunComponent(manager: DESManager, component: IDESComponent): void {
  // A different adapter with the same desId still goes through the manager's guard.
  if (manager.getComponentByEntityId(component.entityId) !== component) manager.registerComponent(component);
}

const failures = new WeakMap<DESRunner, { error: Error; problemId?: string }>();
const invalidBindings = new WeakSet<DESRunner>();
let failureSerial = 0;

/** A failed start lost its registrations; retry through the existing scene teardown and bind. */
export function consumeInvalidDesBinding(runner: DESRunner): boolean {
  return invalidBindings.delete(runner);
}

/** The runner retires startup failures on restart and teardown. */
export function clearDesStartFailure(runner: DESRunner): void {
  const failure = failures.get(runner);
  if (failure?.problemId) clearProblem(failure.problemId);
  failures.delete(runner);
}

/** A failed startup leaves no runnable partial queue and retains its original reason. */
export function startDesRun(runner: DESRunner, body: () => void): void {
  clearDesStartFailure(runner);
  invalidBindings.delete(runner);
  try { body(); }
  catch (error) {
    if (isRunReleased(error)) throw error;
    if (runner.hasSceneBinding && runner.liveInstances.some(instance => instance.scene)) invalidBindings.add(runner);
    try {
      runner.clearMUs();
      runner.getManager().clearComponents();
    } catch (cleanupError) { console.error('[DESRunner] failed startup cleanup:', cleanupError); }
    // Once, with the cause: a field report has it even when nobody reads the Problems list (LOP #541).
    console.error('[DESRunner] start failed:', error);
    failures.set(runner, { error: error instanceof Error ? error : new Error(String(error)) });
    throw error;
  }
}

export function failedDesStart(runner: DESRunner): Error | undefined { return failures.get(runner)?.error; }

/** Tick/step cannot reject a Promise like runFastForward; publish the same error once. */
export function reportFailedDesStart(runner: DESRunner): boolean {
  const failure = failures.get(runner);
  if (!failure) return false;
  if (!failure.problemId) {
    failure.problemId = `des-start-failed:${++failureSerial}`;
    reportProblem({ id: failure.problemId, code: 'des-start-failed', severity: 'error',
      title: 'DES startup failed', detail: String(failure.error) });
  }
  return true;
}
