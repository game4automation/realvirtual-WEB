// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { OdtAnyOfProperty } from './rv-odt-any-of';
import type { StringConstraintFields } from './rv-string-constraints.mjs';

/** Reference traversal crosses both named fields and array items. Item enums
 * may contain non-strings until the field mapper checks them. */
export interface OdtSchemaNode {
  $ref?: string;
  /** Component type targeted by a non-signal ComponentReference (plan-517). */
  refType?: string | string[];
  /** Inline item shape of a STRUCT array (plan-673 `CollisionShapeSet.Shapes`). */
  properties?: Record<string, OdtProperty>;
  items?: OdtSchemaNode & { type?: string; enum?: readonly unknown[] };
}

/** Raw JSON property definition inside an rv-odt.json component `$def`. */
export interface OdtProperty extends OdtSchemaNode, OdtAnyOfProperty, StringConstraintFields {
  /** Custom keyword: label for an explicitly absent authored value. */
  unsetLabel?: string;
  format?: string;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  /** Generated loading gate derived from type-level rule dependencies. */
  hasRules?: boolean;
  type?: string | string[];
  /** Struct item: scalar type is selected by this sibling field. */
  typeFrom?: string;
  enum?: string[];
  enumGates?: Record<string, string>;
  authoringDefault?: unknown;
  /** Informative field description (single source for tooltips and tools). */
  description?: string;
  /** Custom keyword: the reference targets any node, not a component. */
  refTarget?: 'node';
  /** Observational reference accepting several PLC types, without slot authority. */
  refSignalTypes?: readonly string[];
  /** Custom keyword: explicit wire-value → internal-value map (non-identity enums). */
  enumMap?: Record<string, unknown>;
  default?: unknown;
  /** Custom keyword: PLC signal type of a ComponentReference slot. */
  signal?: string;
  /** Custom keyword: Unity→glTF coordinate transform (negate X) on Vector3 refs. */
  unityCoords?: boolean;
  /** Unity Euler ZXY degrees at the file boundary; runtime glTF quaternion. */
  unityEuler?: 'deg';
  /** Custom keyword: named size extents on Vector3 refs (stored order retained). */
  sizeExtents?: string;
  /** Custom keyword (plan-2333): Unity UV-V quantity, negated at the boundary (see FieldDescriptor.unityUv). */
  unityUv?: string;
  /** Custom keyword: field is displayed but never editable. */
  readonly?: boolean;
  /** Custom keyword: field scope ('live' | 'des' | 'none'). */
  scope?: string;
  /** Custom keyword: field is kept for compatibility but drives nothing. */
  deprecated?: boolean;
  /** Custom keyword: UCUM-style unit of a number field (plan-512: SSOT of the inspector suffix). */
  unit?: string;
  /**
   * Standard JSON-Schema bounds of a number field (plan-673): carried into
   * `FieldDescriptor.min`/`max` so the inspector's number editor clamps AT THE
   * INPUT instead of accepting a value the writer later has to reject. Only read
   * on `type: 'number'`; a bound on any other type is ignored.
   */
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  /** Custom keyword (plan-673): drag step / fraction grid of a number field (e.g. `1` for a count). */
  step?: number;
  /** Custom keyword (plan-2330): discrete canonical values of a NUMBER field (see FieldDescriptor.options). */
  options?: number[];
  /** Custom keyword: unit of a signal slot's value on the component side (literal or `@drive-*` token). */
  signalUnit?: string;
  /** Custom keyword: sibling number field carrying a signal slot's unit factor. */
  scaleField?: string;
}

export interface OdtComponentDef {
  /** Informative description of the component type. */
  description?: string;
  properties?: Record<string, OdtProperty>;
  /** Custom keyword: primary field name → array of legacy GLB field names. */
  aliases?: Record<string, string[]>;
}
