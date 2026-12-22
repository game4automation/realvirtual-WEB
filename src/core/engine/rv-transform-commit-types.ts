// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Types (and the refusal) of the transform-commit participants (plan-2516): values a component
 * adds to a NEW move of its node, in the same history step. Registry:
 * `rv-transform-commit-participants.ts`; expansion and atomic apply:
 * `ops/rv-transform-commit-apply.ts` (loaded on the first such move).
 */

import type { Matrix4, Object3D } from 'three';
import type { RvPrimitiveOp, RvTransformNodeOp } from '../ops/rv-unified-ops';
import type { NativeEditOptions } from '../project/rv-native-edit-options';

/** What a participant computes from. Read-only by contract. */
export interface TransformCommitContext {
  readonly node: Object3D;
  readonly path: string;
  /** The NEW transform op. */
  readonly op: RvTransformNodeOp;
  /** Every primitive of the same step, the transform included. */
  readonly composite: readonly RvPrimitiveOp[];
  readonly lineage: 'scene' | 'asset';
  /** The node's world matrix once `op` is applied — computed, never written. */
  readonly targetWorld: Matrix4;
}

export interface TransformCommitParticipant {
  /**
   * The field writes of this move, with concrete `value` and `prev`. SYNCHRONOUS
   * (a promise is refused): computes, never writes (the document refuses an applyOp
   * from inside it). May throw to refuse the move — nothing is applied then.
   */
  expand(ctx: TransformCommitContext): readonly RvPrimitiveOp[];
}

/** Moves of a declared type are refused while its participant is not loaded (R9). */
export interface TransformCommitDeclaration {
  readonly loadingReason: string;
  /** Feature to load on such a refusal. */
  readonly feature?: string;
}

export interface TransformCommitMatch {
  readonly type: string;
  readonly participant: TransformCommitParticipant | null;
  readonly declaration: TransformCommitDeclaration | null;
}

/** A move refused before anything was applied (thrown by the expansion and by participants). */
export class TransformCommitRefusal extends Error {
  constructor(message: string) { super(message); this.name = 'TransformCommitRefusal'; }
}

/** Options of the native document edit; transform participants always run on new moves. */
export type RvApplyOptions = NativeEditOptions;
