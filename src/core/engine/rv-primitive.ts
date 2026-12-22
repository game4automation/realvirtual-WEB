// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { getRegisteredFactories, registerComponent, type ComponentCapabilities, type ComponentSchema, type RVComponent } from './rv-component-registry';

export const PRIMITIVE_TYPE = 'Primitive';
export const PRIMITIVE_GENERATOR_VERSION = 'prim-v1';
export const PRIMITIVE_SHAPES = ['Box', 'Plate', 'Cylinder', 'Tube', 'Sphere', 'Cone'] as const;
export const PRIMITIVE_AXES = ['Up', 'Length', 'Width'] as const;
export const PRIMITIVE_PIVOTS = ['BottomCenter', 'Center'] as const;
export const PRIMITIVE_SNAPS = ['None', 'FlowX'] as const;
export const PRIMITIVE_LIMITS = {
  length: { min: 1, max: 100000, step: 1 },
  TopDiameter: { min: 0, max: 100000, step: 1 },
  WallThickness: { min: 0.1, max: 100000, step: 0.1 },
  Segments: { min: 8, max: 128, step: 1 },
} as const;

const enumMap = (values: readonly string[]): Record<string, string> => Object.fromEntries(values.map(v => [v, v]));
const FRAME = 'Length = X extent, Width = Z extent, Height = Y extent (glTF node frame).';

/**
 * plan-2347 — `Primitive`: a concept body (box, plate, cylinder, tube, sphere, cone) whose
 * geometry is a REAL saved mesh in the fixed child `_Shape`. This module is pure data plus one
 * register function: importing it never registers anything, so the private generator can read
 * the schema without loading the component. Loading and simulating such a model is Community
 * (AGPL); creating and regenerating the shape is the commercial editor's job. No runtime
 * behaviour, no pre-bake hook, no `paramApply` (the geometry is fixed at prepare/bake).
 * WEB-only data schema: no Unity counterpart, no rv-ODT `$def`.
 */
export const PRIMITIVE_SCHEMA: ComponentSchema = {
  Shape: { type: 'enum', enumMap: enumMap(PRIMITIVE_SHAPES), default: 'Box', description: 'Generated shape. Box, Plate and Sphere ignore Axis.' },
  Length: { type: 'number', unit: 'mm', default: 1000, ...PRIMITIVE_LIMITS.length, description: `${FRAME} Axial length for Axis=Length.` },
  Width: { type: 'number', unit: 'mm', default: 500, ...PRIMITIVE_LIMITS.length, description: `${FRAME} Axial length for Axis=Width.` },
  Height: { type: 'number', unit: 'mm', default: 500, ...PRIMITIVE_LIMITS.length, description: `${FRAME} Axial length for Axis=Up.` },
  Diameter: { type: 'number', unit: 'mm', default: 200, ...PRIMITIVE_LIMITS.length, description: 'Round cross-section diameter; Tube outer diameter; Cone bottom diameter.' },
  TopDiameter: { type: 'number', unit: 'mm', default: 0, ...PRIMITIVE_LIMITS.TopDiameter, description: 'Cone top diameter; zero makes an apex.' },
  WallThickness: { type: 'number', unit: 'mm', default: 10, ...PRIMITIVE_LIMITS.WallThickness, description: 'Tube wall thickness, less than half Diameter.' },
  Axis: { type: 'enum', enumMap: enumMap(PRIMITIVE_AXES), default: 'Up', description: 'Cylinder/Tube/Cone: Up uses Height along +Y, Length uses Length along X, Width uses Width along Z. Cone bottom is the -X/-Z end. Box/Plate/Sphere ignore Axis.' },
  Pivot: { type: 'enum', enumMap: enumMap(PRIMITIVE_PIVOTS), default: 'BottomCenter', description: 'BottomCenter rests on Y=0 with X/Z centred; Center centres the bounds.' },
  Segments: { type: 'number', integer: true, default: 32, ...PRIMITIVE_LIMITS.Segments, description: 'Integer circumference subdivisions for round shapes.' },
  Snaps: { type: 'enum', enumMap: enumMap(PRIMITIVE_SNAPS), default: 'None', description: 'Optional snap ports on the X end faces.' },
  SnapTypeId: { type: 'string', default: 'conveyor', description: 'Snap port type for FlowX.' },
  GeometryHash: { type: 'string', default: '', readonly: true, advanced: true, description: 'Hash of the saved geometry recipe.' },
};

export const PRIMITIVE_RECIPE_FIELDS: readonly string[] = Object.freeze(Object.keys(PRIMITIVE_SCHEMA).filter(k => k !== 'GeometryHash'));
export const PLATE_DEFAULT_HEIGHT = 20;

export function primitiveDefaults(shape: string): Record<string, unknown> {
  const defaults = Object.fromEntries(Object.entries(PRIMITIVE_SCHEMA).map(([key, field]) => [key, field.default]));
  defaults.Shape = shape;
  if (shape === 'Plate') defaults.Height = PLATE_DEFAULT_HEIGHT;
  return defaults;
}

export const PRIMITIVE_CAPABILITIES: ComponentCapabilities = {
  authorable: false, claimsNode: true, bake: 'merge', pick: 'select', ui: { badge: '#8098b8' },
  geometryRecipe: { converter: 'primitive', quality: PRIMITIVE_GENERATOR_VERSION, fields: PRIMITIVE_RECIPE_FIELDS, childName: '_Shape' },
};

/** Saved geometry does all the work: there is no runtime behaviour. */
export class RVPrimitive implements RVComponent {
  isOwner = true;
  constructor(readonly node: Object3D) {}
  init(): void {}
}

/** Registers the component (feature body, tests). Idempotent against the live registry, so a
 *  test that reset the registry registers it again. */
export function registerPrimitiveComponent(): void {
  if (getRegisteredFactories().has(PRIMITIVE_TYPE)) return;
  registerComponent({ type: PRIMITIVE_TYPE, displayName: 'Primitive', schema: PRIMITIVE_SCHEMA, capabilities: PRIMITIVE_CAPABILITIES, create: node => new RVPrimitive(node) });
}
