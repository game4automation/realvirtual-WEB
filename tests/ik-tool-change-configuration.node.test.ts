// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { applySchema } from '../src/core/engine/rv-component-registry';
import { RVDrive } from '../src/core/engine/rv-drive';
import { sameToolChangeConfiguration } from '../src/core/engine/rv-ik-tool-change-configuration';
import { chainFromAxisDrives } from '../src/core/engine/rv-robot-chain';
import { robotTree } from './helpers/robot-placement-fixture';

/** Reuse the public 6R fixture, with zero drive offsets so A3=0 is straight.
 * Component-model rules 6/8/10: derive the robot-local chain through the real
 * drives and shared direction conventions. Plugins rules 2/10: no private
 * provider or product runtime import changes. Commands/MCP surfaces are unchanged.
 */
function sixAxisChain() {
  const root = robotTree(true);
  const drives = Array.from({ length: 6 }, (_, i) => {
    const node = root.getObjectByName(`A${i + 1}`)!;
    const drive = new RVDrive(node);
    applySchema(drive as unknown as Record<string, unknown>, RVDrive.schema,
      { ...node.userData.realvirtual.Drive, Offset: 0 });
    drive.initDrive();
    return drive;
  });
  try {
    root.updateWorldMatrix(true, true);
    const chain = chainFromAxisDrives(root, drives, root.getObjectByName('Snap-ZP-robottcp-robot')!);
    if (!chain) throw new Error('Expected the shared 6R fixture to produce a joint chain');
    return chain;
  } finally { drives.forEach(drive => drive.dispose()); }
}

const angles = (elbowDeg: number, wristDeg = 90) => [-27.9, -42.3, elbowDeg, -227.74, wristDeg, -27.9];

describe('tool-change configuration near singularities (LOP #810)', () => {
  const chain = sixAxisChain();
  // Proposed singular band: 1 degree, or |side| < sin(pi / 180), for both
  // signatures and either argument. 0.03 degrees reproduces the incident;
  // 5 degrees and the 30-degree guards lie clearly outside that small band.
  // These vectors test branch filtering, not IK reachability of a new TCP pose.
  const nearSingularCases = [
    { role: 'taught', taughtDeg: 0.03, candidateDeg: -5 },
    { role: 'candidate', taughtDeg: -5, candidateDeg: 0.03 },
  ];

  it.each(nearSingularCases)('accepts the neighbouring elbow branch when the $role elbow is 0.03 degrees from straight', ({ taughtDeg, candidateDeg }) => {
    expect(sameToolChangeConfiguration(chain, angles(taughtDeg), angles(candidateDeg)),
      'LOP #810: a near-straight elbow must not reject the neighbouring branch').toBe(true);
  });

  it.each(nearSingularCases)('accepts the neighbouring wrist branch when the $role wrist is 0.03 degrees from singular', ({ taughtDeg, candidateDeg }) => {
    expect(sameToolChangeConfiguration(chain, angles(30, taughtDeg), angles(30, candidateDeg)),
      'LOP #810: a near-singular wrist must not reject the neighbouring branch').toBe(true);
  });

  it('refuses clearly opposite elbow branches at +/-30 degrees', () => {
    expect(sameToolChangeConfiguration(chain, angles(30), angles(-30)),
      'LOP #810: clearly defined elbow flips must still be refused').toBe(false);
  });

  it('refuses clearly opposite wrist branches at +/-30 degrees', () => {
    expect(sameToolChangeConfiguration(chain, angles(30, 30), angles(30, -30)),
      'LOP #810: clearly defined wrist flips must still be refused').toBe(false);
  });
});
