// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { clearProblem, reportProblem } from '../hmi/problems-store';
import { DEFAULT_HOLD_MS } from './rv-signal-binding-manager';
import type { SignalOwner } from './rv-signal-owners';
import { claimLiveControl, releaseLiveControl, type LiveControlReleaseReason } from './rv-slot-authority';

export const EXTERNAL_OUTPUT_CONFLICT = 'external-output-conflict';

interface Claim {
  /** Current signal name; a rename re-points it so a delayed release still hits the right name. */
  name: string;
  label: string;
  timer?: ReturnType<typeof setTimeout>;
}

/** Announcement-driven ownership. The supplier owns identity, labels and liveness;
 * this unit never queries CONNECT or runs on the simulation tick. */
export class SignalTakeover {
  private readonly claims = new Map<string, Map<string, Claim>>();

  /** With `claimReason` the names of the NEWLY created claims are returned (for the one-time re-apply). */
  reconcile(outputs: ReadonlySet<string>, announced: ReadonlyMap<string, readonly SignalOwner[]>, claimReason?: LiveControlReleaseReason): string[] | undefined {
    let claimed: string[] | undefined;
    const wanted = new Map<string, Map<string, SignalOwner>>();
    for (const [name, owners] of announced) {
      if (!outputs.has(name) || name.startsWith('SIM_')) continue;
      for (const owner of owners) {
        if (!owner.live) continue;
        let byOwner = wanted.get(name);
        if (!byOwner) wanted.set(name, byOwner = new Map());
        byOwner.set(owner.key, owner);
      }
    }
    // Add before releasing: handing a name to another owner never clears its gate.
    for (const [name, owners] of wanted) {
      let claims = this.claims.get(name);
      if (!claims) this.claims.set(name, claims = new Map());
      for (const [key, owner] of owners) {
        let claim = claims.get(key);
        if (!claim) {
          claims.set(key, claim = { name, label: owner.label });
          claimLiveControl(name, key, claimReason);
          if (claimReason) (claimed ??= []).push(name);
        }
        if (claim.timer !== undefined) clearTimeout(claim.timer);
        claim.timer = undefined;
        claim.label = owner.label;
      }
    }
    for (const [name, claims] of this.claims) {
      for (const [key, claim] of claims) {
        if (wanted.get(name)?.has(key) || claim.timer !== undefined) continue;
        claim.timer = setTimeout(() => {
          const current = claim.name;
          claims.delete(key);
          releaseLiveControl(current, key);
          if (claims.size === 0) this.claims.delete(current);
          this.updateConflict(current, claims);
        }, DEFAULT_HOLD_MS);
      }
      this.updateConflict(name, claims);
    }
    return claimed;
  }

  /** A signal rename moves the claims with it (the slot authority has moved the owners already). The store
   * refuses a rename onto a name with retained authority state, so the target has no claims to merge. */
  rename(oldName: string, newName: string): void {
    const claims = this.claims.get(oldName);
    if (!claims) return;
    this.claims.delete(oldName);
    clearProblem(`${EXTERNAL_OUTPUT_CONFLICT}:${oldName}`);
    for (const claim of claims.values()) claim.name = newName;
    this.claims.set(newName, claims);
    this.updateConflict(newName, claims);
  }

  /** Model clear/deactivation: no delayed callback may affect the next scene.
   * `reason` is forwarded to the release edge of every claim (see LiveControlReleaseReason). */
  clear(reason?: LiveControlReleaseReason): void {
    for (const [name, claims] of this.claims) {
      for (const [key, claim] of claims) {
        if (claim.timer !== undefined) clearTimeout(claim.timer);
        releaseLiveControl(name, key, reason);
      }
      clearProblem(`${EXTERNAL_OUTPUT_CONFLICT}:${name}`);
    }
    this.claims.clear();
  }

  private updateConflict(name: string, claims: ReadonlyMap<string, Claim>): void {
    const id = `${EXTERNAL_OUTPUT_CONFLICT}:${name}`;
    if (claims.size < 2) { clearProblem(id); return; }
    const labels = [...claims].map(([key, claim]) => `${claim.label} (${key})`);
    reportProblem({
      id, code: EXTERNAL_OUTPUT_CONFLICT, severity: 'error',
      title: `Multiple interfaces drive ${name}`,
      detail: `Model output ${name} is announced by ${labels.join(', ')}. Disable one source or remove its announcement.`,
      componentType: 'ConnectionMode',
    });
  }
}
