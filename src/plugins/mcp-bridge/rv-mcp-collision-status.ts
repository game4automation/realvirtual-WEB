// SPDX-License-Identifier: AGPL-3.0-only

/** Lean status reads the eager alert store without activating collision detection. */
import { getCollisionAlertSnapshot } from '../../core/hmi/collision-alert-store';

interface CollisionStatusPair {
  a: string;
  aRole: string;
  b: string;
  bRole: string;
}

export type CollisionStatus = { active: 0 } | {
  active: number;
  pairs: CollisionStatusPair[];
  truncated?: true;
  hint: string;
};

export function collisionsStatus(): CollisionStatus {
  const { pairs } = getCollisionAlertSnapshot();
  if (pairs.length === 0) return { active: 0 };
  return {
    active: pairs.length,
    pairs: pairs.slice(0, 10).map(pair => ({
      a: pair.aKey, aRole: pair.aRole, b: pair.bKey, bRole: pair.bRole,
    })),
    ...(pairs.length > 10 ? { truncated: true as const } : {}),
    hint: 'Read details with the read-only command collision.status and clear with collision.reset.',
  };
}
