// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { defineMaterialFlow } from '../src/core/material-flow/define-material-flow';
import { defineLibraryComponent } from '../src/behaviors/_shared/define-library-component';
import { desComponentId, desComponentIdForNode } from '../src/core/material-flow/rv-des-identity';
import { getCapabilities, getRegisteredSchema, getSchemaDefaults, registerCapabilities, registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { ConveyorFlow } from '../src/behaviors/Conveyor';
import { TurntableFlow } from '../src/behaviors/Turntable';
import { ChainTransferFlow } from '../src/behaviors/ChainTransfer';
import '../src/behaviors/OverheadConveyor';
import '../src/behaviors/Agv';
import '../src/core/engine/rv-source';
import '../src/core/engine/rv-sink';
import { LIBRARY_COMPONENT_DEFAULTS } from '../scripts/stamp-library-components.mjs';

describe('material-flow definition identity, carry and authoring declarations', () => {
  it('passes declarations through defineMaterialFlow and preserves them on later schema/capability registrations', () => {
    const type = 'DefinitionFieldsProbe';
    defineMaterialFlow({ type, kind: 'conveyor', schema: {}, continuous: {},
      desIdType: 'StableProbe', carriesToPlacementRoot: true, authorable: true });
    const declarations = { desIdType: 'StableProbe', carriesToPlacementRoot: true, authorable: true };
    expect(getCapabilities(type)).toMatchObject(declarations);
    registerComponentSchema(type, {}, { pick: 'select', bake: 'chunk' });
    expect(getCapabilities(type)).toMatchObject({ ...declarations, pick: 'select', bake: 'chunk' });
    registerCapabilities(type, { ui: { category: 'material-flow' } });
    expect(getCapabilities(type)).toMatchObject(declarations);
    expect(desComponentId('placement#node', type)).toBe('placement#node@StableProbe');
    expect(desComponentIdForNode({ getAddressForNode: () => 'placement#node' }, new Object3D(), type)).toBe('placement#node@StableProbe');
  });

  it('passes the complete declaration through defineLibraryComponent', () => {
    const behavior = defineLibraryComponent({ type: 'LibraryFieldsProbe', kind: 'conveyor',
      schema: {}, continuous: {}, desIdType: 'StableLibraryProbe', carriesToPlacementRoot: true, authorable: true });
    expect(behavior.type).toBe('LibraryFieldsProbe');
    expect(getCapabilities('LibraryFieldsProbe')).toMatchObject({
      desIdType: 'StableLibraryProbe', carriesToPlacementRoot: true, authorable: true,
    });
  });

  it('keeps unspecified declarations conservative and explicitly false declarations false', () => {
    defineMaterialFlow({ type: 'FieldsDefaultProbe', kind: 'conveyor', schema: {}, continuous: {} });
    expect(getCapabilities('FieldsDefaultProbe')).toMatchObject({ desIdType: null, carriesToPlacementRoot: false, authorable: false });
    expect(desComponentId('#node', 'FieldsDefaultProbe')).toBe('#node@FieldsDefaultProbe');
    defineMaterialFlow({ type: 'FieldsFalseProbe', kind: 'conveyor', schema: {}, continuous: {}, carriesToPlacementRoot: false, authorable: false });
    registerComponentSchema('FieldsFalseProbe', {}, { pick: 'select' });
    expect(getCapabilities('FieldsFalseProbe')).toMatchObject({ carriesToPlacementRoot: false, authorable: false });
  });

  it('declares carry and authorability at each component and keeps the ChainTransfer DES id token', () => {
    for (const type of ['Conveyor', 'Turntable', 'ChainTransferUnit', 'OverheadConveyor', 'Agv']) {
      expect(getCapabilities(type), type).toMatchObject({ carriesToPlacementRoot: true, authorable: true });
    }
    for (const type of ['Source', 'Sink']) {
      expect(getCapabilities(type), type).toMatchObject({ carriesToPlacementRoot: false, authorable: true });
    }
    expect(ChainTransferFlow.type).toBe('ChainTransferUnit');
    expect(desComponentId('placement#node', ChainTransferFlow.type)).toBe('placement#node@ChainTransfer');
    expect(getCapabilities('Agv')).toMatchObject({ bake: 'chunk', pick: 'select' });
    expect(ConveyorFlow.models).toEqual([]);
    expect(TurntableFlow.models).toEqual([]);
    expect(ChainTransferFlow.models).toEqual([]);
  });

  it('declares units and limits without changing defaults', () => {
    for (const [type, defaults] of Object.entries(LIBRARY_COMPONENT_DEFAULTS)) {
      expect(getSchemaDefaults(type), `${type} CLI defaults agree with the schema`).toEqual(defaults);
    }
    expect(getRegisteredSchema('Turntable')).toMatchObject({
      RotationSpeed: { unit: 'deg/s', exclusiveMin: 0, default: 45 },
      MaxCapacity: { integer: true, min: 1, default: 1 },
    });
    expect(getRegisteredSchema('Conveyor')).toMatchObject({ PartLength: { min: 0, unit: 'mm' }, PartGap: { min: 0, unit: 'mm' } });
    expect(getRegisteredSchema('ChainTransferUnit')).toMatchObject({ LiftHeight: { min: 0, unit: 'mm', default: 20 } });
    expect(getRegisteredSchema('OverheadConveyor')).toMatchObject({
      TargetSpeed: { unit: 'mm/s' }, Acceleration: { unit: 'mm/s2' }, Pitch: { unit: 'mm' }, StartPhase: { unit: 'mm' },
    });
    expect(getSchemaDefaults('Conveyor')).toEqual({ PartLength: 0, PartGap: 50 });
    expect(getSchemaDefaults('Turntable')).toEqual({ RotationSpeed: 45, MaxCapacity: 1 });
  });
});
