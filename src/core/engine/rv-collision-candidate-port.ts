// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Open candidate seam (plan-2522). Providers supply policy, never geometry or keys. */
import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import type { CollisionRoleName } from './rv-collision-role';
import type { ToolTransform } from './rv-robot-tool-change-port';

export type NodeRegistryView = Pick<NodeRegistry, 'findInParent' | 'findAllInChildren' | 'getAll'>;
export type CollisionOverride = 'None' | 'Ignore' | 'ProtectionZone' | 'IntendedContact';

export interface CandidateGroup {
  /** Runtime identity, never persisted. Pair endpoints refer to this id. */
  id: number;
  kind: 'moving' | 'static' | 'mu';
  root: Object3D;
  /** Subtrees excluded from this group's geometry, including separately owned MUs. */
  cuts: readonly Object3D[];
  role: CollisionRoleName;
  includeHidden: boolean;
}

export type PairReason = 'checked' | 'start-contact' | 'static-static' | 'same-group' | 'adjacent'
  | 'override-ignore' | 'intended-contact' | 'resting-on-transport' | 'gripped';

export interface CandidatePair { a: number; b: number; reason: PairReason }

export interface CollisionCandidateProvider {
  readonly id: string;
  /** Exactly once per full rebuild; pure with respect to the scene. */
  derive(input: CandidateInput): { groups: CandidateGroup[]; pairs: CandidatePair[] };
  /** Additional policy, called only inside the shared body builder. */
  excludeMesh(mesh: Object3D): boolean;
  startContact: StartContactPolicy;
}

export interface CandidateInput {
  registry: NodeRegistryView;
  roots: readonly Object3D[];
  /** WEB-owned identity for deterministic policy ordering; never persisted. */
  bodyKeyOf?(node: Object3D): string;
  /** Logical authoring hierarchy, or live parents after prepare/bake. */
  parentOf?(node: Object3D): Object3D | null;
  /** Effective tool ancestry: coupled to a flange or pinned in a station frame. */
  toolTransformOf?(node: Object3D): ToolTransform | null;
  roleOf(node: Object3D): CollisionRoleName | null;
  overrideOf(node: Object3D): CollisionOverride;
  grippedBy(node: Object3D): Object3D | null;
}

export interface StartContactPolicy {
  /** Opt in to capturing penetrating checked pairs at the run boundary. */
  readonly captureCheckedPairs?: boolean;
  /** Read-only membership in this run's capture, including contacts whose allowance lapsed. */
  isCaptured?(pairKey: string): boolean;
  /** Simulation start/reset only; never at rebuild. Size is the larger body's half diagonal in metres. */
  capture(pairKey: string, a: Object3D, b: Object3D, halfDiagonalM?: number): void;
  /** Called without tick allocations, including when both bodies stayed still. */
  evaluate(pairKey: string, overlapping: boolean, a: Object3D, b: Object3D): 'allowed' | 'hit' | 'free';
  /** Publish deferred diagnostics outside the allocation-free evaluation. */
  flushProblems?(): void;
  preserveOnRebuild(keys: ReadonlySet<string>): void;
  reset(): void;
  dispose(): void;
}

/**
 * WEB owns body identity: derive:<occurrence-qualified address> for group roots,
 * rt:<monotonic number> for unaddressed roots (stable for that live object only),
 * and the existing mu:<id> for MU bodies. No key in this port is document data.
 */
export type CandidateBodyKey = `derive:${string}` | `rt:${number}` | `mu:${number}`;

/** Rebuild-owned transparency records; reading them allocates nothing per tick. */
export interface DerivedPair {
  readonly a: string;
  readonly b: string;
  readonly pairKey: string;
  readonly reason: PairReason;
}

/** Runtime-only group readout, resolved by the shared body builder. */
export interface DerivedGroup {
  readonly key: string;
  readonly root: Object3D;
  readonly kind: CandidateGroup['kind'];
  readonly partCount: number;
}
