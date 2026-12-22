// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { JointChainParams } from '../../src/core/engine/rv-ik-solver';
import { DriveDirection } from '../../src/core/engine/rv-coordinate-utils';

// CRX link geometry (drive signs as in the numerical golden case).
export function policyChain(): JointChainParams {
  return {
    axisHomePos: new Float64Array([0, 0, 0, 0, 0, .245, 0, 0, .71, .15, 0, 0, .39, 0, 0, .1, .15, 0]),
    axisHomeRot: new Float64Array(Array.from({ length: 6 }, () => [0, 0, 0, 1]).flat()),
    axisDir: new Float64Array([0, 0, -1, 0, 1, 0, 0, 1, 0, -1, 0, 0, 0, 1, 0, -1, 0, 0]),
    tcpLocalOffset: [0, 0, 0], tcpLocalRot: [0, 0, 0, 1],
  };
}

export const axis = (lo = -180, hi = 180, currentPosition = 0, Direction = DriveDirection.RotationX) =>
  ({ Direction, UseLimits: true, LowerLimit: lo, UpperLimit: hi, currentPosition });
