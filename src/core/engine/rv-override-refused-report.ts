// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2429 fix round 3 (T1): the Problems entry of an override that tried to set
 * more than `ParametricComponent.Values`. Loaded on demand by `rv-asset-reference.ts`
 * (only when it happens), so the startup path carries no text for it.
 */
import type { Object3D } from 'three';
import { NodeRegistry } from './rv-node-registry';
import { reportProblem } from '../hmi/problems-store';

export function reportRefusedOverride(target: Object3D, fields: readonly string[]): void {
  const nodePath = NodeRegistry.computeNodePath(target) || target.name;
  reportProblem({
    id: `override-parametric-field-refused:${nodePath}`, severity: 'warning', code: 'override-parametric-field-refused',
    title: 'Override of part family code ignored',
    detail: `An override of "${target.name}" tried to set ParametricComponent ${fields.join(', ')}. `
      + 'An override may change Values only; code, runtime, parameters and materials stay those of the asset.',
    nodePath,
  });
}
