// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Shared readable diagnosis for runtime RobotIK, SCARA rig derivation and Problems. */
export function robotChainFrameFailure(node: { name: string }, reason: string): string {
  return `Robot chain frame at "${node.name || '(unnamed)'}" is not rigid: ${reason}.`;
}

/** True for a derivation failure produced by `robotChainFrameFailure`, and for nothing else. */
export function isRobotChainFrameFailure(failure: string | null): boolean {
  return !!failure && /^Robot chain frame at ".*" is not rigid: (sheared|degenerate)\.$/s.test(failure);
}
