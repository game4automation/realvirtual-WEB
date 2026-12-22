// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { RVDrive, type IDriveBehavior } from './rv-drive';
import type { ComponentSchema, ComponentContext, RVComponent } from './rv-component-registry';
import { registerComponentSchema, loadSchemaFromSpec } from './rv-component-registry';
import { NodeRegistry } from './rv-node-registry';
import {
  createSignalWriter,
  type SignalStore,
  type SignalWriter,
} from './rv-signal-store';
import { robotTools } from './rv-robot-tools-port';
import { debug } from './rv-debug';
import { wireValueSignal } from './rv-signal-wiring';
import { SIGNAL_BINDING_RELAY_WRITER_ID, subscribeLiveControlRename, type LiveControlReleaseReason } from './rv-slot-authority';

/**
 * RVDriveFollowPosition — TypeScript port of Drive_FollowPosition.cs
 *
 * The drive follows the PLC-commanded position exactly, every fixed step —
 * used to couple motion / robot controllers to a realvirtual drive:
 *
 *   Drive.CurrentPosition = Position * Scale + Offset            (command)
 *   CurrentPosition       = ((Drive.CurrentPosition - Offset)    (feedback)
 *                            / Scale) * CurrentPositionScale
 *
 * PLC IOs (Unity parity — same field names as Drive_FollowPosition.cs):
 *   Position        — PLCOutput (PLC → drive): commanded position in mm
 *   CurrentPosition — PLCInput  (drive → PLC): position feedback in mm
 *
 * Implements IDriveBehavior — owned by the drive and called from drive.update()
 * BEFORE physics, mirroring Unity's Drive.CalcFixedUpdate() calling its
 * DriveBehaviours. Because the position is copied (not physics-integrated), the
 * behavior writes currentPosition and applies the transform itself; the drive's
 * own physics stays inert (no jog, no active move → updatePositioning returns
 * early), exactly like RVDriveGear.
 *
 * Feedback is written inline in the same update() from the just-set position —
 * this reads the value C# reads in its single CalcFixedUpdate, so the two paths
 * are frame-exact.
 */
export class RVDriveFollowPosition implements IDriveBehavior, RVComponent {
  // Loaded from the rv-ODT specification (schema/v1/rv-odt.json, plan-187).
  static readonly schema: ComponentSchema = loadSchemaFromSpec('Drive_FollowPosition');

  // directPosition is a held input level (released by neutralize), not reset state.
  // K5: the handover state goes BEFORE the drive reset; the end of the reset transaction retires the old run's
  // releases (rv-viewer-simulation), so no pre-reset pose is held and the Rule-7 replay is no resume edge.
  resetRunState(): void {
    this.holdPosition = null;
    this.wasLive = false;
    this.resumeOnLocalWrite = false;
    this.handoverPending = false;
    this.handoverHold = false;
  }

  readonly node: Object3D;
  isOwner = true;

  // ComponentRef → resolved to SignalStore address strings (null when not wired).
  Position: string | null = null;
  CurrentPosition: string | null = null;
  InHome: string | null = null;
  InWork: string | null = null;
  Enable: string | null = null;

  // Settings (PascalCase, parity with C#).
  Offset = 0;
  Scale = 1;
  CurrentPositionScale = 1;
  ScaleFeedbackPosition = true;
  HomePosition = 0;
  WorkPosition = 0;
  PositionTolerance = 0.5;

  private drive: RVDrive | null = null;
  private signalStore: SignalStore | null = null;
  private signalWriter: SignalWriter | null = null;
  private positionSignalName: string | null = null;
  /** @internal read by the robot-motion handover (rv-robot-motion-epoch.ts). */
  directPosition: number | null = null;
  /** @internal written by the robot-motion handover (rv-robot-motion-epoch.ts). */
  holdPosition: number | null = null;
  private wasLive = false;
  // Direct inputs are held levels, not run state. Remember even a neutralized
  // input so a used follower retains its historical live-release lifecycle.
  private hasDirectCommand = false;
  liveControlled = false;
  /** @internal cleared by the robot-motion handover (rv-robot-motion-epoch.ts). */
  resumeOnLocalWrite = false;
  private readonly controlUnsubs: (() => void)[] = [];
  private enabled = true;
  private unsubscribeEnable: (() => void) | null = null;
  private feedbackCb: ((drive: RVDrive) => void) | null = null;
  private readonly feedbackListeners: (() => void)[] = [];
  // ── plan-2404 Phase 2c: handover state. The decisions live in the lazy
  //    rv-robot-motion-epoch.ts behind the stateless seam robotTools.handover (RobotIK activation or DES restore) ──
  /** A robot motion released this axis and this follower has not consumed that release yet. */
  handoverPending = false;
  /** Holding the actual pose after a robot motion until the next accepted write on Position (K6). */
  handoverHold = false;
  /** K6 settings baseline: Scale and Offset at the last release; a change against it resumes. */
  handoverScale = 1;
  handoverOffset = 0;
  /** Last robot-motion epoch this follower consumed; never snapshotted, rebased on the live counter (R2-2). */
  handoverSeen = 0;

  constructor(node: Object3D) {
    this.node = node;
  }

  /** The drive this follower commands (null before init / after dispose). */
  get followedDrive(): RVDrive | null { return this.drive; }

  /** A binding release retains its historical hold. A direct owner's release
   * waits for the local planner to synchronise the setpoint to the actual pose.
   * A `scope-transfer` release hands the signal to a whole-model takeover whose external source keeps
   * writing it, so nothing is latched and the follower keeps following the incoming positions. */
  onLiveControlChanged(signal: string, controlled: boolean, owner: string, _wasControlled?: boolean, reason?: LiveControlReleaseReason): void {
    // A binding owner keeps exactly the historical tick-based latch (wasLive in update()); this hook is only for
    // direct owners and the scope-transfer reason, so a reset-cleared latch cannot be re-created by a binding release.
    if (owner === 'binding' || signal !== this.positionSignalName) return;
    this.wasLive = controlled;
    if (!controlled && reason === 'scope-transfer') {
      this.holdPosition = null;
      this.resumeOnLocalWrite = false;
      return;
    }
    this.holdPosition = controlled ? null : (this.drive?.currentPosition ?? null);
    this.resumeOnLocalWrite = !controlled && owner !== 'binding';
  }

  motionInputAuthority(): 'local' | 'live' | 'forced' {
    return robotTools.current?.follower(this.node, this.signalStore, this.Position) ?? 'local';
  }

  manualJogRefusal(): string | undefined {
    if (this.drive && (!this.enabled || this.holdPosition !== null || this.directPosition !== null || this.Position)) {
      return `Drive_FollowPosition controls '${this.drive.name}'${!this.enabled ? ' (Enable is false)' : ''}`;
    }
  }

  commandPosition(value: boolean | number): void {
    this.hasDirectCommand = true;
    this.directPosition = Number(value) * this.Scale + this.Offset;
  }

  neutralizePosition(): void {
    this.directPosition = null;
    this.drive?.setSignedSpeed(0);
  }

  /** Optional enable interlock, independent of live/forced position authority. */
  commandEnable(value: boolean | number): void {
    this.hasDirectCommand = true;
    // plan-2404 Phase 2c (K6): Enable false -> true resumes a handover; a replayed unchanged level does not.
    if (value !== false && !this.enabled) robotTools.handover?.resume(this);
    this.enabled = value !== false;
    if (!this.enabled && this.drive) {
      this.drive.stop();
      this.drive.targetPosition = this.drive.currentPosition;
    }
  }

  neutralizeEnable(): void {
    this.enabled = true;
  }

  addFeedbackListener(cb: () => void): void {
    if (!this.feedbackListeners.includes(cb)) this.feedbackListeners.push(cb);
  }

  removeFeedbackListener(cb: () => void): void {
    const index = this.feedbackListeners.indexOf(cb);
    if (index >= 0) this.feedbackListeners.splice(index, 1);
  }

  readFeedbackSlot(slot: string): boolean | number {
    if (slot === 'InHome' || slot === 'InWork') {
      const tolerance = this.PositionTolerance;
      return this.drive !== null && Number.isFinite(tolerance) && tolerance > 0
        && Math.abs(this.drive.currentPosition - (slot === 'InHome' ? this.HomePosition : this.WorkPosition)) <= tolerance;
    }
    if (slot !== 'CurrentPosition') throw new Error(`[Drive_FollowPosition] Unknown feedback slot "${slot}"`);
    const drive = this.drive;
    if (!drive) return 0;
    const scale = this.Scale || 1;
    return this.ScaleFeedbackPosition
      ? ((drive.currentPosition - this.Offset) / scale) * this.CurrentPositionScale
      : drive.currentPosition;
  }

  private writePositionFeedback(): void {
    if (this.CurrentPosition) {
      this.signalWriter?.setByPath(this.CurrentPosition, this.readFeedbackSlot('CurrentPosition'));
    }
  }

  private writeEndPositionFeedback(): void {
    if (this.InHome) this.signalWriter?.setByPath(this.InHome, this.readFeedbackSlot('InHome'));
    if (this.InWork) this.signalWriter?.setByPath(this.InWork, this.readFeedbackSlot('InWork'));
  }

  init(context: ComponentContext): void {
    const path = NodeRegistry.computeNodePath(this.node);

    const drive = context.registry.getByPath<RVDrive>('Drive', path);
    if (!drive) {
      console.warn(`[Drive_FollowPosition] No Drive found at "${path}" — behavior inactive`);
      return;
    }
    this.drive = drive;
    // plan-2404 Phase 2c: a (re)built follower starts without handover history.
    this.handoverSeen = drive.robotMotion?.epoch ?? 0;
    this.signalStore = context.signalStore;
    this.signalWriter = createSignalWriter(
      context.signalStore,
      `component:Drive_FollowPosition:${path}`,
      'component',
      { slotContext: path },
    );
    // A slot the reference resolution left as a non-string (a malformed or
    // unresolved reference object) is unwired, as for every other drive slot —
    // kept, it would claim the axis every tick and be read as a path.
    if (typeof this.Position !== 'string') this.Position = null;
    if (typeof this.CurrentPosition !== 'string') this.CurrentPosition = null;
    if (typeof this.InHome !== 'string') this.InHome = null;
    if (typeof this.InWork !== 'string') this.InWork = null;
    if (typeof this.Enable !== 'string') this.Enable = null;
    this.positionSignalName = this.Position
      ? (context.signalStore.nameForPath(this.Position) ?? null)
      : null;

    // The live-control registrations of this drive and its inputs belong to the Signal scope
    // (SignalScopeRegistrations, owned by the connection-mode controller); only the hand-back hooks live here.
    if (this.positionSignalName) {
      // The signal identity follows a rename, so the release hook keeps recognising the Position signal.
      this.controlUnsubs.push(subscribeLiveControlRename((from, to) => { if (from === this.positionSignalName) this.positionSignalName = to; }));
      this.controlUnsubs.push(context.signalStore.subscribeAppliedWrite(this.positionSignalName, writer => {
        // plan-2404 Phase 2c (K6): an accepted write may resume a handover (a binding relay is live control).
        if (writer?.writerId !== SIGNAL_BINDING_RELAY_WRITER_ID) robotTools.handover?.resume(this);
        if (!this.resumeOnLocalWrite || drive.liveControlled || !writer
          || writer.writerId === 'unknown' || writer.writerId === SIGNAL_BINDING_RELAY_WRITER_ID) return;
        if (writer.writerKind === 'component' || writer.writerKind === 'behavior'
          || writer.writerKind === 'sdk' || writer.writerKind === 'plugin') {
          this.holdPosition = null;
          this.resumeOnLocalWrite = false;
        }
      }));
    }

    // An unresolved Enable has delivered no explicit false and leaves motion
    // enabled. Preserve that default rather than coercing a missing value.
    this.unsubscribeEnable = wireValueSignal(
      context.signalStore, this.Enable, (value) => { if (typeof value !== 'string') this.commandEnable(value); },
      `Drive_FollowPosition "${drive.name}": Enable signal`, context.reapply,
    ).unsubscribe;

    // Register self as a drive behavior so drive.update() calls our update().
    drive.driveBehaviors.push(this);
    this.feedbackCb = () => {
      this.writeEndPositionFeedback();
      for (let i = 0; i < this.feedbackListeners.length; i++) this.feedbackListeners[i]();
    };
    drive.addAfterUpdate(this.feedbackCb);
    this.writeEndPositionFeedback();

    debug('loader',
      `  Drive_FollowPosition "${drive.name}": ` +
      `pos="${this.Position}" fb="${this.CurrentPosition}" ` +
      `scale=${this.Scale} offset=${this.Offset}`);
  }

  /** Called every fixed timestep from the drive's update(), before physics.
   *  Snaps the drive to the commanded position and writes the feedback. */
  update(dt: number): void {
    const drive = this.drive;
    const store = this.signalStore;
    if (!drive || !store) return;
    // Recording playback owns the transform — don't fight it.
    if (drive.positionOverwrite) return;

    // A disconnected control binding neutralizes its target signal to zero.
    // Latch the last live position before reading that neutralized value, then
    // release the latch only on a new live binding or an explicit operator force.
    const external = drive.liveControlled
      || (this.positionSignalName !== null && store.isForced(this.positionSignalName));
    if (external) {
      this.holdPosition = null;
    } else if (this.wasLive && (this.Position !== null || this.Enable !== null || this.hasDirectCommand
      || this.directPosition !== null || this.holdPosition !== null || !this.enabled)) {
      // An unused follower must not acquire the drive just because another
      // behavior or a whole-model takeover released live control (plan-2688).
      this.holdPosition = drive.currentPosition;
    }
    this.wasLive = drive.liveControlled;

    // plan-2404 Phase 2c (C1/C3): on a robot axis, or with a restored handover, the lazy handover decides; while a
    // robot motion owns the axis: no command, no claim, feedback only (signals 6). Unbound followers never take part.
    if ((drive.robotMotion !== null || this.handoverPending || this.handoverHold)
      && (this.Position !== null || this.directPosition !== null)
      && robotTools.handover?.update(this, drive, external)) {
      this.writePositionFeedback();
      return;
    }

    // Claim the axis for this tick whenever this behavior is actually the one
    // deciding the position — held, directly commanded, or reading a bound
    // signal. The drive then skips its own jog / positioning, which would
    // otherwise integrate straight over what is written just below.
    if (!this.enabled || this.holdPosition !== null || this.directPosition !== null || this.Position) {
      drive.positionClaimedThisTick = true;
    }

    // Command: follow the PLC position exactly (mirrors Drive.SetPosition()).
    if (!this.enabled) {
      drive.setSignedSpeed(0);
    } else if (this.holdPosition !== null) {
      drive.currentPosition = this.holdPosition;
      drive.setSignedSpeed(0);
      drive.applyToNode();
    } else if (this.directPosition !== null || this.Position) {
      const prev = drive.currentPosition;
      const target = this.directPosition
        ?? (store.getFloatByPath(this.Position!) * this.Scale + this.Offset);
      drive.currentPosition = target;
      // Derive speed from the position delta so charts show data. isRunning is
      // left FALSE on purpose: the drive's own positioning must stay inert so it
      // doesn't integrate toward targetPosition and overwrite the followed value
      // (same reason RVDriveGear copies position without arming physics).
      drive.setSignedSpeed(dt > 0 ? (target - prev) / dt : 0);
      drive.applyToNode();
      if (target !== prev) drive.markBehaviorChanged();
    }

    // Feedback: report the current position back to the PLC.
    this.writePositionFeedback();
    // An idle, unclaimed drive has no physics update and skips after-update
    // dispatch. Refresh feedback here too so edited windows take effect while
    // the follower has no position command. Moving drives publish after physics.
    if (!drive.positionClaimedThisTick && !drive.isRunning && !drive.jogForward && !drive.jogBackward
      && drive.currentSpeed === 0) this.feedbackCb?.(drive);
  }

  dispose(): void {
    for (const unsubscribe of this.controlUnsubs) unsubscribe();
    this.controlUnsubs.length = 0;
    this.unsubscribeEnable?.();
    this.unsubscribeEnable = null;
    if (this.drive) {
      const index = this.drive.driveBehaviors.indexOf(this);
      if (index >= 0) this.drive.driveBehaviors.splice(index, 1);
      if (this.feedbackCb) this.drive.removeAfterUpdate(this.feedbackCb);
    }
    this.feedbackCb = null;
    this.drive = null;
    this.signalStore = null;
    this.signalWriter = null;
    this.positionSignalName = null;
    this.holdPosition = null;
    this.wasLive = false;
    this.resumeOnLocalWrite = false;
    this.handoverPending = false;
    this.handoverHold = false;
    this.handoverSeen = 0;
    this.feedbackListeners.length = 0;
  }
}

// Register schema so rv-extras-validator auto-derives CONSUMED fields.
registerComponentSchema('Drive_FollowPosition', RVDriveFollowPosition.schema, {
  bake: 'chunk', // sits on the Drive node it extends — moves with it (plan-753 §2.3)
  authorable: true, // addable in the asset editor on a node that carries a Drive
  ui: { badge: '#29b6f6' },
});
