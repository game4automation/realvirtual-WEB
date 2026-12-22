// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Transform-commit participant registry (plan-2516); types and rules: `rv-transform-commit-types.ts`. */

import type { Object3D } from 'three';
import type { RvOp } from '../ops/rv-unified-ops';
import type { TransformCommitDeclaration, TransformCommitMatch, TransformCommitParticipant } from './rv-transform-commit-types';

const participants = new Map<string, TransformCommitParticipant>();
const declarations = new Map<string, TransformCommitDeclaration>();

/** After a complete document step, including undo/redo. Observers never run during expansion or rollback. */
const commitObservers = new Set<(resolve: (path: string) => Object3D | null) => void>();
export function observeTransformDocumentCommits(observer: (resolve: (path: string) => Object3D | null) => void): () => void {
  commitObservers.add(observer);
  return () => { commitObservers.delete(observer); };
}
export function notifyTransformDocumentCommitted(resolve?: (path: string) => Object3D | null): void {
  if (!resolve) return;
  for (const observer of commitObservers) {
    try { observer(resolve); } catch (error) { console.warn('[transform-commit] observer failed', error); }
  }
}

/**
 * The removal only removes this registration. Participants are synchronous: an
 * async `expand` is refused HERE, before it can ever run (its continuation could
 * otherwise write after its move was refused — review round 3).
 */
export function registerTransformCommitParticipant(type: string, participant: TransformCommitParticipant): () => void {
  const kind = (participant.expand as { constructor?: { name?: string } }).constructor?.name;
  if (kind === 'AsyncFunction' || kind === 'AsyncGeneratorFunction') {
    throw new TypeError(`The transform-commit participant of ${type} must be synchronous (expand is async)`);
  }
  participants.set(type, participant);
  return () => { if (participants.get(type) === participant) participants.delete(type); };
}

export function declareTransformCommit(type: string, declaration: TransformCommitDeclaration | null): void {
  if (declaration) declarations.set(type, declaration);
  else declarations.delete(type);
}

/** The participating components of `node` (its rv extras keys), or null. */
export function transformCommitMatchesOn(node: Object3D): TransformCommitMatch[] | null {
  const extras = node.userData?.realvirtual as Record<string, unknown> | undefined;
  if (!extras || typeof extras !== 'object') return null;
  let out: TransformCommitMatch[] | null = null;
  for (const type of Object.keys(extras)) {
    const participant = participants.get(type) ?? null;
    const declaration = declarations.get(type) ?? null;
    if (participant || declaration) (out ??= []).push({ type, participant, declaration });
  }
  return out;
}

/** Does `op` move a node with a participating component? The document's null-cost check. */
export function movesParticipatingNode(op: RvOp, resolve?: (path: string) => Object3D | null): boolean {
  if (!resolve || (participants.size === 0 && declarations.size === 0)) return false;
  for (const child of op.kind === 'composite' ? op.ops : [op]) {
    const node = child.kind === 'transformNode' ? resolve(child.nodePath) : null;
    if (node && transformCommitMatchesOn(node)) return true;
  }
  return false;
}
