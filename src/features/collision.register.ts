// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 9
// plan-781 F21: collision detection loads on demand (pattern of signal-connector.register.ts).
// Every viewer declares it; the load path awaits `component:CollisionRole` before the build
// (a Source with `CollisionRoleForMUs` ≠ None counts too). `collision.watch` activates it;
// `collision.status` / `collision.reset` answer without loading it. Type-only imports.
import type { FeatureLoader } from '../core/rv-feature-loader';
import { registerFieldTypeTrigger } from '../core/engine/rv-component-types';

export const COLLISION_FEATURE = 'collision';

export function defineCollisionFeature(features: FeatureLoader): void {
  registerFieldTypeTrigger('SceneSettings', 'collisionPairs', 'CollisionRole', v => v === 'Automatic');
  features.define({
    id: COLLISION_FEATURE,
    label: 'Collision detection',
    activation: ['component:CollisionRole', 'command:collision.watch'],
    origin: 'core',
    load: () => import('./collision.body'),
  });
}
