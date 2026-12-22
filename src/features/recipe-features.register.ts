// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @feature-index core 19
// The features of components whose geometry is generated from recipe fields (Primitive, Sign).
// This only DEFINES them (each body stays a dynamic import in its own register file); it exists so
// the viewer's core-feature list stays one line per group.
import type { FeatureLoader } from '../core/rv-feature-loader';
import { definePrimitiveFeature } from './primitive.register';
import { defineSignFeature } from './sign.register';

export function defineRecipeFeatures(features: FeatureLoader): void {
  definePrimitiveFeature(features);
  defineSignFeature(features);
}
