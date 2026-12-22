// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect } from 'vitest';
import type { CommandRegistry, ExecuteResult } from '../../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../../src/core/rv-viewer';

// These tables also drive the tests in the named harness files: no coverage-only ids.
export const SCOPE_PROOFS = ['signal.force', 'signal.unforce', 'signal.unforceAll', 'test.scope.status'];
export const FAULT_PROOFS = ['test.fault.set', 'test.fault.clear'];
export const MU_PROOFS = ['mu.list', 'mu.spawn'];
export const SIM_PROOFS = ['sim.playPause', 'sim.reset', 'sim.speedOverride',
  'signal.setBool', 'signal.setFloat', 'signal.setText'];
export const PROVEN_COMMANDS = [...SCOPE_PROOFS, ...FAULT_PROOFS, ...MU_PROOFS, ...SIM_PROOFS];

export function abortVariants(ids: readonly string[]) {
  return ids.flatMap(id => [false, true].map(before => ({ id, before })));
}

/** Warm the real descriptor loader so immediate abort actually exercises run(). */
export async function proveBounded(registry: CommandRegistry, viewer: RVViewer,
  id: string, args: unknown, before: boolean) {
  await registry.preload([id]);
  expect(registry.enabled(id, args, viewer)).toBe(true);
  const abort = new AbortController();
  if (before) abort.abort();
  const pending = registry.execute(id, args, { viewer, origin: 'mcp', signal: abort.signal });
  if (!before) abort.abort();
  let result: ExecuteResult | undefined;
  let rejected = false;
  void pending.then(value => { result = value; }, () => { rejected = true; });
  // Only microtasks: a timer-dependent or never-ending implementation fails here
  // instead of waiting for Vitest's wall-clock timeout. No simulation tick runs.
  for (let turn = 0; turn < 100 && !result && !rejected; turn++) await Promise.resolve();
  expect(rejected).toBe(false);
  expect(result, `${id} must settle without advancing time (before=${before})`).toBeDefined();
  // A pre-aborted dispatch must be refused; after dispatch these finite paths
  // have already entered the real implementation and must finish successfully.
  expect(result).toMatchObject(before ? { ok: false, kind: 'stale' } : { ok: true });
  return result!;
}
