// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Foreign MUs are never changed; an owned carrier containing one stays unchanged.
 * Only wholly owned subtrees are removed, descendants first. */
import type { RVMovingUnit, InstancedMovingUnit } from './rv-mu';
import type { RVTransportManager } from './rv-transport-manager';
import { unloadMu } from './rv-mu-load';
import { getConnectionHolds } from './rv-connection-hold';
import { forgetMuInFlowLedgers } from '../sdk/rv-sdk-flow';

type AnyMU = RVMovingUnit | InstancedMovingUnit;
const testScopeMarks = new WeakMap<AnyMU, string>();

/** Snapshot active MUs and every passive load, by instance identity. */
export function inventoryMUs(tm: RVTransportManager): Set<AnyMU> {
  const inventory = new Set<AnyMU>();
  const visit = (mu: AnyMU): void => {
    if (inventory.has(mu)) return;
    inventory.add(mu);
    if (!mu.isInstanced) mu.loadedMus.forEach(visit);
  };
  tm.mus.forEach(visit);
  return inventory;
}

export function markTestScopeMU(mu: AnyMU, scopeId: string): void {
  testScopeMarks.set(mu, scopeId);
}
export function isTestScopeMU(mu: AnyMU): boolean {
  return testScopeMarks.has(mu);
}
/** Creator ownership deliberately survives movement and data edits (plan MU1). */
export function testScopeOwnsMU(mu: AnyMU, token: string): boolean {
  return testScopeMarks.get(mu) === token;
}
export function clearTemporaryTestScopeMU(mu: AnyMU, token: string): void {
  if (testScopeOwnsMU(mu, token)) testScopeMarks.delete(mu);
}
/** Synchronous on purpose: pagehide revertSync uses exactly the regular revert path. */
export function rollbackTestScopeMU(tm: RVTransportManager, mu: AnyMU, token: string): void {
  rollback(tm, [mu], token);
}

export function rollbackTestScopeMUs(tm: RVTransportManager, token: string): void {
  rollback(tm, [...tm.mus], token);
}

function rollback(tm: RVTransportManager, roots: AnyMU[], token: string): void {
  const known = inventoryMUs(tm);
  const own = (mu: AnyMU) => testScopeOwnsMU(mu, token);
  const nodes = new Map([...known].map(mu => [mu.node, mu]));
  const selected = new Set<AnyMU>();
  const select = (mu: AnyMU): void => {
    if (selected.has(mu)) return;
    selected.add(mu);
    if (!mu.isInstanced) mu.loadedMus.forEach(select);
    mu.node.traverse(node => { const child = nodes.get(node); if (child && child !== mu) select(child); });
  };
  roots.forEach(select);
  const depth = (mu: AnyMU): number => {
    let n = 0;
    for (let node = mu.node.parent; node; node = node.parent) n++;
    if (!mu.isInstanced) for (let carrier = mu.loadedOn; carrier; carrier = carrier.loadedOn) n++;
    return n;
  };
  const owned = [...selected].filter(own).sort((a, b) => depth(b) - depth(a));
  const failures: string[] = [], errors: unknown[] = [];
  // MU-scoped traversal: load relations plus actual scene descendants, including holds.
  const foreign = (root: AnyMU): string | undefined => {
    const seen = new Set<AnyMU>();
    const visit = (mu: AnyMU): string | undefined => {
      if (seen.has(mu)) return;
      seen.add(mu);
      if (!own(mu)) return `${!mu.isInstanced && mu.heldBy ? 'holds' : 'carries'} foreign MU ${mu.id}`;
      if (!mu.isInstanced) for (const load of mu.loadedMus) {
        const reason = visit(load);
        if (reason) return reason;
      }
      let reason: string | undefined;
      mu.node.traverse(node => { const child = nodes.get(node); if (!reason && child && child !== mu) reason = visit(child); });
      return reason;
    };
    return visit(root);
  };
  for (const mu of owned) {
    let holds = '', flow = '';
    try {
      if (!tm.hasMU(mu) && (mu.isInstanced || (!mu.loadedOn && !mu.node.parent))) continue;
      // Fresh local check also recognises active MUs created by earlier callbacks.
      for (const active of tm.mus) nodes.set(active.node, active);
      const reason = foreign(mu);
      if (reason) throw new Error(reason);
      const ancestors = new Set<AnyMU>();
      for (let node = mu.node.parent; node; node = node.parent) { const carrier = nodes.get(node); if (carrier) ancestors.add(carrier); }
      if (!mu.isInstanced) for (let carrier = mu.loadedOn; carrier; carrier = carrier.loadedOn) ancestors.add(carrier);
      for (const carrier of ancestors) if (own(carrier) && foreign(carrier)) throw new Error('on a carrier that stays');
      if (!mu.isInstanced && !tm.hasMU(mu) && !mu.loadedOn) throw new Error('MU still exists outside the active set; no public removal path');
      if (!mu.isInstanced && mu.loadedMus.length) throw new Error('owned load remains; on a carrier that stays');
      mu.node.traverse(node => {
        const child = nodes.get(node);
        if (child && child !== mu) throw new Error(`owned descendant ${child.id} remains`);
      });
      if (!own(mu)) throw new Error('MU ownership changed');
      holds = 'holds partially released';
      getConnectionHolds().releaseForRemoval(mu.id);
      holds = 'holds released';
      flow = 'flow bookings partially released';
      forgetMuInFlowLedgers(mu.id);
      flow = 'flow bookings released';
      // unloadMu only unlinks this owned load and activates it; the foreign
      // carrier changes only by losing its load. removeMU removes the owned node.
      if (!mu.isInstanced && mu.loadedOn) unloadMu(mu, tm);
      tm.removeMU(mu, false);
      if (tm.hasMU(mu) || (!mu.isInstanced && (mu.loadedOn || mu.node.parent))) throw new Error('public removal left the MU alive');
    } catch (error) {
      failures.push(`MU ${mu.id}: ${error instanceof Error ? error.message : String(error)}${holds ? `; ${holds}` : ''}${flow ? `; ${flow}` : ''}`);
      errors.push(error);
    }
  }
  // Physics-managed occupation stays until the provider's next tick; paused physics retains it.
  try { tm.refreshDetection(); } catch (error) {
    failures.push(`sensor refresh: ${error instanceof Error ? error.message : String(error)}`);
    errors.push(error);
  }
  if (failures.length) throw Object.assign(new Error(`leftover: ${failures.join('; ')}`), { cause: errors[0], errors });
}
