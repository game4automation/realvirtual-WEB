// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import rvOdt from '../schema/v1/rv-odt.json';
import { normalizeRefTypes } from '../src/core/engine/rv-ref-types';
import { fieldMetaOf } from '../src/core/engine/rv-field-meta';
import { NON_ODT_REF_TYPES, listReferenceCandidates, pickableReferenceFields, referenceTargetOf } from '../src/core/hmi/rv-reference-field';

interface Property {
  $ref?: string;
  signal?: string;
  refType?: string | string[];
  refTarget?: string;
  refSignalTypes?: string[];
}
const defs = (rvOdt as unknown as { $defs: Record<string, { properties?: Record<string, Property> }> }).$defs;

// Frozen expectations from main, independent of the schema under test.
const PARITY = Object.freeze({
  components: Object.freeze({
    'LogicStep_WaitForSensor.Sensor': 'Sensor',
    'LogicStep_DriveTo.drive': 'Drive',
    'LogicStep_StartDriveTo.drive': 'Drive',
    'LogicStep_DriveToPosition.drive': 'Drive',
    'LogicStep_SetDriveSpeed.drive': 'Drive',
    'LogicStep_StartDriveSpeed.drive': 'Drive',
    'LogicStep_GripPick.Grip': 'Grip',
    'LogicStep_GripPlace.Grip': 'Grip',
    'MotionGroup.Program': 'PLCProgram',
    'PLCTest.Target': 'PLCProgram',
    'PackPattern.ActiveSlotTarget': 'GripTarget',
    'PackPattern.CarrierSensor': 'Sensor',
    'TrainingLock.StartScenario': 'Scenario',
    // plan-2410 P3: these relations may name the mount.
    'MotionGroup.Kinematics': ['RobotIK', 'AssetSocket'],
    'Drive_Gear.MasterDrive': 'Drive',
    'TransportSurface.DriveReference': 'Drive',
    'DriveTextureScrolling.drive': 'Drive',
    'Grip.PartToGrip': 'Sensor',
    'Zone.ActivationDrive': 'Drive',
    'IKPath.RobotIK': ['RobotIK', 'AssetSocket'],
    'ExternalAxis.Robot': ['RobotIK', 'AssetSocket'],
    'LogicStep_WaitForZone.Zone': 'Zone',
    'MUPusher.Drive': 'Drive',
    'MUPusher.Pusher': 'Grip',
    'MUPusher.Sensor': 'Sensor',
    'MUPusher.ReleaseSurface': 'TransportSurface',
    'MUDataWriter.Sensor': 'Sensor',
    'BarcodeReader.Sensor': 'Sensor',
  }),
  bool: Object.freeze(['LogicStep_SetSignalBool.Signal', 'LogicStep_WaitForSignalBool.Signal',
    'LogicStep_JumpOnSignal.Signal', 'Grip.SignalPick', 'Grip.SignalPlace', 'Drive_ErraticPosition.SignalEnable']),
  float: Object.freeze(['LogicStep_SetSignalFloat.Signal', 'LogicStep_WaitForSignalFloat.Signal']),
  all: Object.freeze(['SignalFault.Target']),
  nodes: Object.freeze(['PackPattern.Reference']),
});

// Section B expectations are literal, never derived from annotations.
const NEW_COMPONENTS = Object.freeze({
  'Chain.ConnectedDrive': 'Drive', 'KinematicJoint.DrivenBy': 'Drive',
  'SceneButtonBase.moveable': 'SceneButtonMoveable',
  'Pump.pipe': 'Pipe',
  'WebPhysicsZone2D.Surface': 'TransportSurface',
  'KinematicTarget.Mechanism': 'KinematicMechanism', 'MechanismPath.Mechanism': 'KinematicMechanism',
  'MechanismTarget.Mechanism': 'KinematicMechanism', 'MechanismTrajectory.Mechanism': 'KinematicMechanism',
  'MechanismPath.Trajectory': 'MechanismTrajectory', 'LogicStep_IKPath.IKPath': 'IKPath',
  'LogicStep_MechanismPath.MechanismPath': 'MechanismPath',
});
const NEW_NODES = Object.freeze(['RibbonPath.SlitAtRoller', 'KinematicTarget.TargetLink',
  'MotionGroup.Frame', 'MotionGroup.WorkObject', 'MotionGroup.WorldFrame',
  'MechanismPath.TargetLink', 'MechanismTrajectory.TargetLink', 'EnergyChain.Anchor', 'EnergyChain.Follower',
  'Chain.ChainElement', 'RibbonRoller.MantleMesh', 'RibbonWinder.MantleMesh', 'RibbonWinder.RollMesh',
  'RibbonDancer.MantleMesh', 'RibbonPath.Material', 'InstanceScope.PrefixNode']);
const NEW_BOOL_INPUT = Object.freeze([
  'IKPath.SignalIsStarted', 'IKPath.SignalEnded', 'IKTarget.SetSignal',
  'MechanismTarget.SetSignal', 'MechanismPath.SignalIsStarted', 'MechanismPath.SignalEnded',
  'ReplayRecording.IsReplayingSignal',
]);
const NEW_BOOL_OUTPUT = Object.freeze([
  'IKPath.SignalStart', 'IKTarget.WaitForSignal', 'MechanismTarget.WaitForSignal',
  'MechanismPath.SignalStart', 'ReplayRecording.StartOnSignal',
]);
const NEW_BOOL_OBSERVERS = Object.freeze([
  'WebSensor.SignalBool', 'WebDiagnostics.SignalBool', 'WebError.SignalError',
  'WebVisibility.SignalVisible', 'WebVisibility.SignalError', 'CustomRuntimeInstruction.signal',
]);

function target(key: string) {
  const [type, field] = key.split('.');
  return referenceTargetOf(type, field);
}
function signals(keys: readonly string[], signalTypes: string[]) {
  for (const key of keys) expect(target(key), key).toEqual({ kind: 'signal', signalTypes });
}

const EXCEPTIONS: Readonly<Record<string, string>> = Object.freeze({
  'KinematicJoint.BodyA': 'Mechanism links are authored by mechanism commands; plan-522 9.8 asserts no node picker. Open decision.',
  'KinematicJoint.BodyB': 'Mechanism links are authored by mechanism commands; plan-522 9.8 asserts no node picker. Open decision.',
  'Pipe.source': 'Union Tank/Pump/Pipe; Tank is not a $def.',
  'Pipe.destination': 'Union Tank/Pump/Pipe; Tank is not a $def.',
  'ConnectSignal.ConnectedSignal': 'Base Signal includes text signals.',
  'RibbonPath.ConnectedDrive': 'Deprecated and ignored.',
});


describe('reference targets from schema (plan-2407 9.8)', () => {
  it('preserves every previously resolved target', () => {
    for (const [key, componentType] of Object.entries(PARITY.components)) {
      expect(target(key), key).toEqual({ kind: 'component', componentType });
    }
    signals(PARITY.bool, ['PLCInputBool', 'PLCOutputBool']);
    signals(PARITY.float, ['PLCInputFloat', 'PLCOutputFloat']);
    signals(PARITY.all, ['PLCInputBool', 'PLCOutputBool', 'PLCInputFloat', 'PLCOutputFloat', 'PLCInputInt', 'PLCOutputInt']);
    for (const key of PARITY.nodes) expect(target(key), key).toEqual({ kind: 'node' });
  });

  it('resolves all newly annotated fields', () => {
    for (const [key, componentType] of Object.entries(NEW_COMPONENTS)) {
      expect(target(key), key).toEqual({ kind: 'component', componentType });
    }
    for (const key of NEW_NODES) expect(target(key), key).toEqual({ kind: 'node' });
    signals(NEW_BOOL_INPUT, ['PLCInputBool']);
    signals(NEW_BOOL_OUTPUT, ['PLCOutputBool']);
    signals(NEW_BOOL_OBSERVERS, ['PLCInputBool', 'PLCOutputBool']);
    signals(['LogicStep_DriveTo.DestinationFromPLCOutput'], ['PLCOutputFloat']);
    signals(['WebSensor.SignalInt', 'WebDiagnostics.SignalInt'], ['PLCInputInt', 'PLCOutputInt']);
  });

  it('accepts a node carrying only RibbonDancer for the slit roller', () => {
    const root = new Object3D();
    const dancer = new Object3D();
    dancer.name = 'Dancer';
    dancer.userData.realvirtual = { RibbonDancer: {} };
    root.add(dancer);
    const target = referenceTargetOf('RibbonPath', 'SlitAtRoller');
    expect(target).toEqual({ kind: 'node' });
    expect(listReferenceCandidates(cb => cb('Dancer', dancer), target!, root)).toEqual([
      { path: 'Dancer', componentType: '', label: 'Dancer' },
    ]);
  });

  it('resolves numbered logic-step instances like their base type', () => {
    expect(referenceTargetOf('LogicStep_DriveTo_1', 'drive')).toEqual({ kind: 'component', componentType: 'Drive' });
    expect(referenceTargetOf('LogicStep_DriveTo_1', 'drive')).toEqual(referenceTargetOf('LogicStep_DriveTo', 'drive'));
    expect(pickableReferenceFields('LogicStep_DriveTo_1')).toEqual(pickableReferenceFields('LogicStep_DriveTo'));
  });

  it('keeps unresolved, nested, array and value fields out of single-reference pickers', () => {
    for (const key of Object.keys(EXCEPTIONS)) expect(target(key), key).toBeNull();
    expect(referenceTargetOf('WebStartLayout', 'Panels')).toBeNull();
    expect(referenceTargetOf('WebStartLayout', 'Panels[].Target')).toBeNull();
    expect(referenceTargetOf('LogicStep_DriveTo', 'Destination')).toBeNull();
  });

  it('never confuses observational references and signal slots', () => {
    let references = 0;
    let slots = 0;
    for (const [type, def] of Object.entries(defs)) {
      const pickable = pickableReferenceFields(type);
      for (const [field, prop] of Object.entries(def.properties ?? {})) {
        if (prop.refSignalTypes) {
          references++;
          expect(fieldMetaOf(type, field)?.signal, `${type}.${field}`).toBeUndefined();
          expect(pickable.find(p => p.field === field)?.target, `${type}.${field}`).toEqual({ kind: 'signal', signalTypes: prop.refSignalTypes });
        }
        if (prop.signal) {
          slots++;
          expect(referenceTargetOf(type, field), `${type}.${field}`).toBeNull();
          expect(pickable.some(p => p.field === field), `${type}.${field}`).toBe(false);
        }
      }
    }
    expect(references).toBeGreaterThan(0);
    expect(slots).toBeGreaterThan(0);
  });

  it('justifies external types', () => {
    expect(Object.keys(NON_ODT_REF_TYPES)).toEqual(['PLCProgram']);
    for (const reason of Object.values(NON_ODT_REF_TYPES)) expect(reason.trim()).not.toBe('');
  });

  it('every top-level single reference has a justified target or explicit exception', () => {
    for (const reason of Object.values(EXCEPTIONS)) expect(reason.trim()).not.toBe('');
    for (const [type, def] of Object.entries(defs)) {
      for (const [field, prop] of Object.entries(def.properties ?? {})) {
        if (prop.$ref !== '#/$defs/ComponentReference') continue;
        const key = `${type}.${field}`;
        if (prop.refType) {
          expect(prop.signal, key).toBeUndefined();
          for (const type of normalizeRefTypes(prop.refType)) {
            expect(defs[type] || Object.hasOwn(NON_ODT_REF_TYPES, type), key).toBeTruthy();
          }
        }
        if (prop.signal) continue;
        expect(Boolean(prop.refType || prop.refTarget || prop.refSignalTypes?.length || EXCEPTIONS[key]), key).toBe(true);
      }
    }
  });
});
