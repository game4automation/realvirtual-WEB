// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { FeatureLoader } from '../core/rv-feature-loader';

export const PRIMITIVE_FEATURE = 'primitive';
export function definePrimitiveFeature(features: FeatureLoader): void {
  features.define({
    id: PRIMITIVE_FEATURE, label: 'Primitive', origin: 'core',
    activation: ['component:Primitive', 'command:editor.createPrimitive', 'command:editor.regeneratePrimitive'],
    load: () => import('./primitive.body'),
  });
}
