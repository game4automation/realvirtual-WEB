// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2397 Phase 2 (2.7a F, review 2397 #10): a DES snapshot while an IKPath segment moves on a robot with an
 * external axis is refused by NAME (EXTERNAL_AXIS_SNAPSHOT_UNSUPPORTED) before anything is captured or changed, in the
 * blocker reason and in `capture`; an idle path and a robot without an external axis snapshot as before.
 * The state of that segment gets a DTO in Phase 7.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { EXTERNAL_AXIS_SNAPSHOT_UNSUPPORTED, ikSnapshotBlockerReason, ikSnapshotParticipant } from '../src/plugins/des/rv-des-ik-snapshot';
import { buildRig, RAIL, SIX } from './helpers/external-axis-rig';

beforeEach(() => { releaseAllAxes(); resetExternalAxisLinks(); resetProblemsForTests(); });
afterEach(() => { resetExternalAxisLinks(); });

describe('DES snapshot with an external axis (2.7a F)', () => {
  it('refuses a moving rail segment by name in the blocker reason and in capture, and snapshots an idle path', () => {
    const rig = buildRig(SIX(), RAIL, [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 1500 }]);
    const addressOf = (node: { name: string }) => `Cell/${node.name}`;
    const participant = ikSnapshotParticipant({ paths: () => [rig.path] }, addressOf as never);
    expect(ikSnapshotBlockerReason([rig.path], addressOf as never)).toBeNull();
    expect(() => participant.capture()).not.toThrow();

    rig.path.startPath();
    rig.tick(0.01);
    rig.tick(0.01);
    expect(rig.path.externalAxisMotionActive).toBe(true);
    const before = [...rig.joints, rig.rail].map(d => d.currentPosition);
    expect(ikSnapshotBlockerReason([rig.path], addressOf as never)).toContain(EXTERNAL_AXIS_SNAPSHOT_UNSUPPORTED);
    let thrown: (Error & { code?: string }) | null = null;
    try { participant.capture(); } catch (e) { thrown = e as Error & { code?: string }; }
    expect(thrown?.code).toBe(EXTERNAL_AXIS_SNAPSHOT_UNSUPPORTED);
    expect(thrown?.message).toContain(EXTERNAL_AXIS_SNAPSHOT_UNSUPPORTED);
    // refused BEFORE any state change: the drives did not move because of the attempt
    expect([...rig.joints, rig.rail].map(d => d.currentPosition)).toEqual(before);

    rig.run();
    expect(rig.path.PathIsFinished).toBe(true);
    expect(rig.path.externalAxisMotionActive).toBe(false);
    expect(ikSnapshotBlockerReason([rig.path], addressOf as never)).toBeNull();
  });

  it('a robot without an external axis is never refused by this code (F15)', () => {
    const rig = buildRig(SIX(), RAIL, [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 0 }], false);
    rig.path.startPath();
    rig.tick(0.01);
    expect(rig.path.externalAxisMotionActive).toBe(false);
    expect(ikSnapshotBlockerReason([rig.path], ((n: { name: string }) => n.name) as never) ?? '').not.toContain(EXTERNAL_AXIS_SNAPSHOT_UNSUPPORTED);
  });
});
