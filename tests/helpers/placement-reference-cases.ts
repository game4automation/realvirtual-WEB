// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Object3D, type Group } from 'three';
import { setNodeId } from '../../src/core/engine/rv-node-id';

const ref = (componentType: string) => ({ type: 'ComponentReference', address: 'p#target', componentType });

/** Authored holders, including unregistered/private components: admission must
 * inspect stored data even when no public runtime factory can construct it. */
export const unsupportedPlacementReferences = [
  { component: 'LogicStep_DriveTo', field: 'drive', value: ref('realvirtual.Drive') },
  { component: 'LogicStep_WaitForSensor', field: 'Sensor', value: ref('realvirtual.Sensor') },
  { component: 'IKPath', field: 'StartNextPath', value: ref('realvirtual.IKPath') },
  { component: 'Grip', field: 'PickAlignWithObject', value: { address: 'p#target' } },
  { component: 'Source', field: 'Destination', value: { address: 'p#target' } },
  { component: 'Source', field: 'ThisObjectAsMU', value: { address: 'p#target' } },
  { component: 'Kinematic', field: 'Parent', value: { address: 'p#target' } },
  { component: 'Chain', field: 'ConnectedDrive', value: ref('realvirtual.Drive') },
  { component: 'MotionGroup', field: 'Kinematics', value: [ref('realvirtual.Kinematic')] },
] as const;

export function addPlacementReferenceTarget(asset: Group): void {
  const target = new Object3D(); target.name = 'Target'; setNodeId(target, 'target');
  target.userData.realvirtual = { ...target.userData.realvirtual,
    Drive: { Direction: 'LinearX' }, Sensor: { UseRaycast: false }, IKPath: {}, Kinematic: {} };
  asset.add(target);
}

export function addPlacementReferenceHolder(document: Group, c: typeof unsupportedPlacementReferences[number]): void {
  const holder = new Object3D(); holder.name = 'Holder'; setNodeId(holder, 'holder');
  holder.userData.realvirtual = { ...holder.userData.realvirtual, Grip: { DirectlyGrip: true },
    [c.component]: { [c.field]: structuredClone(c.value) } };
  if (c.component.startsWith('LogicStep_')) {
    const logic = new Object3D(); logic.name = 'Logic'; setNodeId(logic, 'logic');
    logic.userData.realvirtual = { ...logic.userData.realvirtual, LogicStep_SerialContainer: {} };
    logic.add(holder); document.add(logic);
  } else document.add(holder);
}
