// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Read-only save eligibility, shared by the writer and live audits (plan-2648 P1).
 * No address/ID creation, value edits, bindings or console warnings belong here.
 */
import type { Object3D } from 'three';
import type { NodeRegistry, StoredRead } from './rv-node-registry';
import { referenceContextOf, type ReferenceResolutionContext } from './rv-reference-context';
import { storedReferenceForm, storedReferenceValue, type StoredUnresolvedReason } from './rv-node-path-rewrite.mjs';
import { findByNameInSubtree } from './rv-traverse-utils';
import { authoredReferenceTarget } from './rv-reference-authored-target';

/** Optional readers let raw-JSON audits use the same path decision without a file. */
export type ReferenceWriteRegistry = Pick<NodeRegistry, 'resolveWithStage'>
  & Partial<Pick<NodeRegistry, 'readStoredRef' | 'rootOfOccurrence' | 'enclosingScope' | 'findNodeForUser' | 'getPathForNode'>>;

/** `guess` remains in the diagnostic type for callers comparing the old writer. */
export type WriteVia = 'address' | 'migrated' | 'exact' | 'user' | 'guess';
export type WriteTarget =
  | { status: 'resolved'; node: Object3D; via: WriteVia; address?: string; stage?: string }
  | { status: 'pending'; address: string }
  | { status: 'unresolved'; reason: StoredUnresolvedReason; path?: string; address?: string; saveRefusedReason?: string };

/** Diagnostic only; persisted reasons remain missing/ambiguous/synthetic-target. */
export const SAVE_REFUSAL_REASON = 'Saving this reference is refused: the written path has no exact or proven authored target. '
  + 'Guessed matches cannot be stored as addresses. A runtime name binding may still exist; correct the reference before saving.';

const EXACT_STAGES: ReadonlySet<string> = new Set(['exact', 'alias', 'space']);

/** The file verdict first; legacy input needs an exact or identity-proven target.
 * Declared NAME fields keep their own rule. `exactOnly` skips user input.
 */
export function referenceTargetForWrite(
  registry: ReferenceWriteRegistry,
  referrer: Object3D,
  value: unknown,
  opts?: { context?: ReferenceResolutionContext; componentType?: string; exactOnly?: boolean; kind?: 'path' | 'name' },
): WriteTarget {
  const stored = storedReferenceValue(value);
  if (stored === null) return { status: 'unresolved', reason: 'missing' };
  const context = opts?.context ?? referenceContextOf(referrer, value);
  const scope = context ? registry.rootOfOccurrence?.(context.occurrence) ?? referrer : referrer;
  const form = storedReferenceForm(value);
  const r: StoredRead = registry.readStoredRef?.(referrer, stored, { kind: opts?.kind, ...(context ? { context } : {}) })
    ?? (form?.form === 'path' ? { status: 'legacy', path: form.path, reason: 'no-document' } : { status: 'unresolved', reason: 'missing' });
  if (r.status === 'resolved') return { status: 'resolved', node: r.node, via: r.via, address: r.address };
  if (r.status === 'pending') return { status: 'pending', address: r.address };
  if (r.status === 'unresolved') {
    return {
      status: 'unresolved', reason: r.reason,
      ...(r.path !== undefined ? { path: r.path } : {}),
      ...(r.address !== undefined ? { address: r.address } : {}),
    };
  }
  const path = r.path;
  if (opts?.kind === 'name') {
    const byName = findByNameInSubtree(registry.enclosingScope?.(scope).root ?? scope, path);
    if (byName) return { status: 'resolved', node: byName, via: 'exact', stage: 'name-in-subtree' };
  }
  const ct = opts?.componentType ?? '';
  // Keep the untyped exact retry: a typed name hit must never suppress it (plan-2297).
  const exact = registry.resolveWithStage({ path }, ct, scope, { skipNameStages: true })
    ?? (ct !== '' ? registry.resolveWithStage({ path }, '', scope, { skipNameStages: true }) : null);
  if (exact && EXACT_STAGES.has(exact.stage)) return { status: 'resolved', node: exact.node, via: 'exact', stage: exact.stage };
  // A rename/move can leave the file's migration index and loader aliases at
  // the old location. The complete current authored hierarchy is still proof;
  // a stage name, sanitized spelling or matching tail alone never is.
  if (registry.enclosingScope && registry.getPathForNode) {
    const authored = authoredReferenceTarget(path, registry.enclosingScope(scope),
      node => registry.getPathForNode!(node) !== null);
    if (authored) return { status: 'resolved', node: authored, via: 'user', stage: 'authored' };
  }
  if (opts?.exactOnly) return { status: 'unresolved', reason: 'missing', path };
  const user = registry.findNodeForUser?.(path, undefined, { quiet: true });
  if (user?.via === 'guess') {
    // D13/D16, node-identity rule 4: even a unique global suffix is no proof.
    return { status: 'unresolved', reason: 'missing', path,
      saveRefusedReason: `${SAVE_REFUSAL_REASON} Rejected lookup stage: ${user.stage ?? 'fallback'}.` };
  }
  if (user) return { status: 'resolved', node: user.node, via: 'user' };
  return { status: 'unresolved', reason: 'missing', path };
}
