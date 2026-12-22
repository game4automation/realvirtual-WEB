// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { geometryRecipeOf, getCapabilities, getRegisteredFactories, paramApplyOf, registerCapabilities, registerGeometryRecipe } from '../src/core/engine/rv-component-registry';
import { PLATE_DEFAULT_HEIGHT, PRIMITIVE_CAPABILITIES, PRIMITIVE_GENERATOR_VERSION, PRIMITIVE_RECIPE_FIELDS, PRIMITIVE_SCHEMA, RVPrimitive, primitiveDefaults, registerPrimitiveComponent } from '../src/core/engine/rv-primitive';

describe('Primitive data component (plan-2347 9.2)', () => {
  it('describes every recipe field and its defaults, limits and units', () => {
    expect(Object.keys(PRIMITIVE_SCHEMA)).toEqual(['Shape', 'Length', 'Width', 'Height', 'Diameter', 'TopDiameter', 'WallThickness', 'Axis', 'Pivot', 'Segments', 'Snaps', 'SnapTypeId', 'GeometryHash']);
    expect(PRIMITIVE_RECIPE_FIELDS).toEqual(Object.keys(PRIMITIVE_SCHEMA).slice(0, -1));
    for (const [key, field] of Object.entries(PRIMITIVE_SCHEMA)) {
      expect(field.type, key).toBeTruthy();
      expect(field.default, key).toBeDefined();
      if (field.type === 'number') {
        expect(field.min, key).toBeTypeOf('number');
        expect(field.max, key).toBeTypeOf('number');
        expect(field.step, key).toBeGreaterThan(0);
        expect(field.description, key).toBeTruthy();
        // The axis mapping is documented on the three extent fields (component-model 3).
        if (['Length', 'Width', 'Height'].includes(key)) {
          expect(field.description, key).toContain('Length = X extent, Width = Z extent, Height = Y extent');
        }
        expect(field.unit, key).toBe(key === 'Segments' ? undefined : 'mm');
      }
    }
    expect(PRIMITIVE_SCHEMA.Segments.integer).toBe(true);
    expect(PRIMITIVE_SCHEMA.GeometryHash).toMatchObject({ readonly: true, advanced: true });
    expect(primitiveDefaults('Plate').Height).toBe(PLATE_DEFAULT_HEIGHT);
    expect(PLATE_DEFAULT_HEIGHT).toBe(20);
    expect(primitiveDefaults('Box').Height).toBe(500);
  });

  it('registers idempotently, claims/selects the node and merges its saved mesh without runtime work', () => {
    registerPrimitiveComponent();
    const factory = getRegisteredFactories().get('Primitive');
    registerPrimitiveComponent();
    expect(getRegisteredFactories().get('Primitive')).toBe(factory);
    expect(getCapabilities('Primitive')).toMatchObject({ authorable: false, claimsNode: true, bake: 'merge', pick: 'select', dynamicGeometry: false, onPreBake: null });
    expect(paramApplyOf('Primitive')).toBeNull();
    const node = new Object3D();
    const component = factory!.create(node, null);
    expect(component).toBeInstanceOf(RVPrimitive);
    (component as RVPrimitive).init();
    expect(node.children).toHaveLength(0);
  });

  it('keeps the recipe on capability replacement and resolves deduplicated keys', () => {
    registerPrimitiveComponent();
    const recipe = { converter: 'primitive', quality: PRIMITIVE_GENERATOR_VERSION, fields: PRIMITIVE_RECIPE_FIELDS, childName: '_Shape' };
    expect(geometryRecipeOf('Primitive')).toEqual(recipe);
    try {
      registerCapabilities('Primitive', { pick: 'select' });
      expect(geometryRecipeOf('Primitive')).toEqual(recipe);
      expect(geometryRecipeOf('Primitive_2')).toEqual(recipe);
      registerGeometryRecipe('Primitive_2', { ...recipe, quality: 'override' });
      expect(geometryRecipeOf('Primitive_2')?.quality).toBe('override');
      registerGeometryRecipe('Primitive_2', null);
      expect(geometryRecipeOf('Primitive_2')).toEqual(recipe);
      expect(geometryRecipeOf('NoRecipe')).toBeNull();
    } finally {
      registerGeometryRecipe('Primitive_2', null);
      registerCapabilities('Primitive', PRIMITIVE_CAPABILITIES);
    }
  });
});
