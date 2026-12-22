// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// The names of the additive web fields on Unity-mirrored components (component-model Golden Rule 9), as the
// inspector needs them at runtime. Reason, plan, version, default and unit of each field are the AUDIT metadata of
// `web-only-fields-audit.ts` (tests only, not in the startup bundle); a guard compares the two lists.
const WEB_ONLY: Readonly<Record<string, readonly string[]>> = {
  CADLink: ['SourcePath'],
  // plan-2645: carriage modes Off/Ratio/External and signed ratio remain web-only.
  IKPath: ['SignalHold', 'WorkObjectX', 'WorkObjectY', 'WorkObjectZ', 'WorkObjectA', 'WorkObjectB', 'WorkObjectC', 'WorkObjectValid', 'WorkObjectHomePos', 'WorkObjectHomeRot', 'TrackJumpLimit', 'TrackJumpLimitRot', 'InSyncTolerance', 'InSyncToleranceRot', 'CarriageFollowMode', 'CarriageFollowRatio', 'CarriageLag', 'CarriageReserve', 'TrackFault', 'InSync', 'Role'],
  CollisionRole: ['Override'],
  IKTarget: ['ToolChange', 'ToolSeat', 'ExpectedTool', 'ExternalAxisMode', 'ExternalAxisPos'],
  // plan-2439: Unity has no tool socket; null retains its authored TCP/flange.
  RobotIK: ['ExternalAxisTravelWeight', 'ExternalAxisJointReserveWeight', 'ExternalAxisOffsetWeight', 'ExternalAxisPreferredOffset', 'TcpOrientationSource', 'ToolOffsetConvention', 'ToolSocket', 'JogStepLinear', 'JogStepAngular', 'JogSpeed', 'HomeJoints'],
  PLCOutputBool: ['Global', 'Unit', 'Format'],
  PLCInputBool: ['Global', 'Unit', 'Format'],
  PLCOutputFloat: ['Global', 'Unit', 'Format'],
  PLCInputFloat: ['Global', 'Unit', 'Format'],
  PLCOutputInt: ['Global', 'Unit', 'Format'],
  PLCInputInt: ['Global', 'Unit', 'Format'],
  PLCOutputText: ['Global', 'MaxLength', 'Unit', 'Format'],
  PLCInputText: ['Global', 'MaxLength', 'Unit', 'Format'],
  Drive_FollowPosition: ['HomePosition', 'WorkPosition', 'PositionTolerance', 'InHome', 'InWork', 'Enable'],
  Sensor: ['PreciseTiming'],
  Grip: ['MaxPickCount'],
  Source: ['ArrivalDistribution', 'HideVisuals', 'RandomLateral', 'LateralRange', 'RandomRotation', 'RotationRange', 'RandomSeed'],
  DriveTextureScrolling: ['StaticFaceAxis', 'ScrollMaterialName'],
  Sign: ['SizeMm'],
  WebPivot: ['MountHeight'],
};

/** The registered web-only field names of a component type (empty when it has none). */
export function webOnlyFieldsOf(component: string): readonly string[] { return WEB_ONLY[component] ?? []; }

/** Every component type that carries web-only fields (the guard compares it with the audit registry). */
export function webOnlyComponents(): readonly string[] { return Object.keys(WEB_ONLY); }
