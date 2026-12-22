// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { registerPrimitiveComponent } from '../core/engine/rv-primitive';
import { registerPrimitiveFieldRenderers } from '../core/hmi/rv-primitive-field-renderer';
import { registerUiMeta } from '../core/engine/rv-ui-meta';

registerUiMeta('Primitive', { rules: [
  { id: 'tube-wall', rule: 'lessThan', left: 'WallThickness', right: { mul: ['Diameter', 0.5] },
    when: { field: 'Shape', eq: 'Tube' }, message: 'WallThickness must be less than half Diameter.', severity: 'error' },
  { id: 'tube-diameter', rule: 'greaterThan', left: 'Diameter', right: { mul: ['WallThickness', 2] },
    when: { field: 'Shape', eq: 'Tube' }, message: 'Diameter must be more than twice WallThickness.', severity: 'error' },
], fields: {
  Length: { visibleWhen: { any: [
    { field: 'Shape', in: ['Box', 'Plate'] },
    { all: [{ field: 'Shape', in: ['Cylinder', 'Tube', 'Cone'] }, { field: 'Axis', eq: 'Length' }] },
  ] } },
  Width: { visibleWhen: { any: [
    { field: 'Shape', in: ['Box', 'Plate'] },
    { all: [{ field: 'Shape', in: ['Cylinder', 'Tube', 'Cone'] }, { field: 'Axis', eq: 'Width' }] },
  ] } },
  Height: { visibleWhen: { any: [
    { field: 'Shape', in: ['Box', 'Plate'] },
    { all: [{ field: 'Shape', in: ['Cylinder', 'Tube', 'Cone'] }, { field: 'Axis', eq: 'Up' }] },
  ] } },
  Diameter: { visibleWhen: { field: 'Shape', in: ['Cylinder', 'Tube', 'Cone', 'Sphere'] } },
  Segments: { visibleWhen: { field: 'Shape', in: ['Cylinder', 'Tube', 'Cone', 'Sphere'] } },
  TopDiameter: { visibleWhen: { field: 'Shape', eq: 'Cone' } },
  WallThickness: { visibleWhen: { field: 'Shape', eq: 'Tube' } },
  Axis: { visibleWhen: { field: 'Shape', in: ['Cylinder', 'Tube', 'Cone'] } },
  SnapTypeId: { visibleWhen: { field: 'Snaps', eq: 'FlowX' } },
} });

registerPrimitiveComponent();
registerPrimitiveFieldRenderers();
export function activate(): void {}
