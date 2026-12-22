// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { isReleased } from '../rv-release-gate';
import { commandRegistry, type CommandDescriptor, type CommandRegistry } from './rv-command-registry';
export const MOTION_TARGET_UNAVAILABLE = 'unavailable: Motion targets need the commercial virtual PLC';
export const MOTION_PATH_CHECK_UNAVAILABLE = 'unavailable: Motion path checking needs the commercial virtual PLC';
export const MOTION_REACH_CHECK_UNAVAILABLE = 'unavailable: Motion target reachability checks need the commercial virtual PLC';
export const MOTION_CONNECT_FOLLOWER_UNAVAILABLE = 'unavailable: Connecting motion followers needs the commercial virtual PLC';
export function createMotionCommandDescriptors(): CommandDescriptor[] {
  return [{
    id: 'motion.target.set', label: 'Edit motion target', readOnly: false, toolClass: 'edit', scope: 'authoring',
    available: true, availableNow: () => isReleased('robot.pointGizmo'),
    get unavailableReason() { return isReleased('robot.pointGizmo') ? MOTION_TARGET_UNAVAILABLE : 'Motion target editing is unavailable (robot.pointGizmo)'; },
    argsSchema: { target: 'string', positionJson: 'string', rotationJson: 'string', configuration: 'string', rail: 'number', automaticRail: 'boolean' },
    macro: true, undoLabel: 'Edit motion target',
    impl: () => import('./motion-target-command-impl').then(m => m.motionTargetSet),
  }, {
    id: 'motion.connectFollower', label: 'Connect follower', readOnly: false, toolClass: 'edit',
    scope: 'authoring', available: true, unavailableReason: MOTION_CONNECT_FOLLOWER_UNAVAILABLE,
    argsSchema: { group: 'string', index: 'number' }, macro: true, undoLabel: 'Connect motion follower',
    impl: () => import('./motion-connect-follower-command-impl').then(m => m.motionConnectFollower),
  }, {
    id: 'motion.group.targets', label: 'Read motion targets', readOnly: true, toolClass: 'read',
    scope: 'none', available: true, unavailableReason: MOTION_TARGET_UNAVAILABLE, argsSchema: {},
    impl: () => import('./motion-target-command-impl').then(m => m.motionGroupTargets),
  }, {
    id: 'motion.group.checkTargets', label: 'Check motion targets', readOnly: true, toolClass: 'read',
    scope: 'none', available: true, unavailableReason: MOTION_REACH_CHECK_UNAVAILABLE, argsSchema: { groupPath: 'string' },
    impl: () => import('./motion-target-command-impl').then(m => m.motionGroupCheckTargets),
  }, {
    id: 'motion.path.check', label: 'Check motion path', readOnly: true, toolClass: 'read',
    scope: 'none', available: true, unavailableReason: MOTION_PATH_CHECK_UNAVAILABLE,
    // moves: { type: 'ptp'|'lin', pose: [X,Y,Z,Rx,Ry,Rz] OR point: '<declared ST name>', velocity?, acceleration?, deceleration?, jerk? }[].
    // Exactly one of pose (MCS mm / Euler XYZ degrees) or point (MotionTarget.Variable in this group).
    // Points use WorkObject PCS without the running PLC coordinate transform; the result echoes the MCS pose.
    // PTP dynamics are percentages, LIN dynamics are physical units. The flat schema keeps moves as object[].
    // Defaults: current joints, sampleDeg=2, sampleMm=10, maxSamples=200 per move; 0 dynamics = group default.
    argsSchema: { groupPath: 'string', startAxes: 'number[]', moves: 'object[]',
      sampleDeg: 'number', sampleMm: 'number', maxSamples: 'number' },
    impl: () => import('./motion-path-check-command-impl').then(m => m.motionPathCheck),
  }];
}
const registered = new WeakSet<CommandRegistry>();
export function ensureMotionCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const descriptor of createMotionCommandDescriptors()) registry.register(descriptor);
}
