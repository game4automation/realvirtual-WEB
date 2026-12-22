// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { RVDrive, type IDriveBehavior } from './rv-drive';
import type { ComponentSchema, ComponentContext, RVComponent } from './rv-component-registry';
import { registerComponentSchema, loadSchemaFromSpec } from './rv-component-registry';
import { NodeRegistry } from './rv-node-registry';
import type { SignalStore } from './rv-signal-store';
import { debug } from './rv-debug';

/**
 * RVErraticDriver - TypeScript port of Drive_ErraticPosition.cs
 *
 * Continuously moves a drive to random positions between MinPos and MaxPos.
 * When one target is reached, picks a new random target.
 *
 * If SignalEnable is set, the drive only moves while the signal is true.
 * When the signal goes false, the drive returns to position 0 and stops.
 *
 * Implements IDriveBehavior — owned by the drive and called during drive.update(),
 * mirroring Unity's Drive.CalcFixedUpdate() calling its DriveBehaviours.
 *
 * Implements RVComponent — wired via schema + init() like all other components.
 */
export class RVErraticDriver implements IDriveBehavior, RVComponent {
  // Loaded from the rv-ODT specification (schema/v1/rv-odt.json, plan-187).
  static readonly schema: ComponentSchema = loadSchemaFromSpec('Drive_ErraticPosition');

  resetRunState(): void { this.driving = false; this.destPos = 0; this.movingToZero = false; }

  readonly node: Object3D;
  isOwner = true;

  // Schema-mapped properties (PascalCase = C# Inspector field names)
  MinPos = 0;
  MaxPos = 100;
  Speed = 100;
  IterateBetweenMaxAndMin = false;

  /** Signal address that enables/disables erratic movement (null = always enabled).
   *  Resolved from ComponentRef by resolveComponentRefs() before init() is called. */
  SignalEnable: string | null = null;

  // Set in init() after drive lookup
  drive: RVDrive | null = null;
  private signalStore: SignalStore | null = null;

  random: (() => number) | null = null;

  // Runtime state
  private driving = false;
  get cycleAlive(): boolean { return !!this.drive && this.isOwner && (this.isEnabled || this.movingToZero); }
  private destPos = 0;
  private movingToZero = false;
  private readonly tolerance = 0.01;

  constructor(node: Object3D) {
    this.node = node;
  }

  manualJogRefusal(): string | undefined {
    if (this.drive) return `Drive_ErraticPosition controls '${this.drive.name}'`;
  }

  /**
   * A takeover claim of SignalEnable stopped the drive (controlled stop). Enable is a LEVEL, so the next
   * update picks a new target while it is TRUE; without this the stopped move would wait forever for a
   * destination it can no longer reach.
   */
  onLiveControlChanged(_signal: string, controlled: boolean, owner: string, wasControlled: boolean): void {
    if (controlled && !wasControlled && owner !== 'binding') { this.driving = false; this.movingToZero = false; }
  }

  init(context: ComponentContext): void {
    const path = NodeRegistry.computeNodePath(this.node);

    // Find the Drive registered on the same node
    const drive = context.registry.getByPath<RVDrive>('Drive', path);
    if (!drive) {
      console.warn(`[RVErraticDriver] No Drive found at "${path}" — behavior inactive`);
      return;
    }
    this.drive = drive;

    // Apply fallback from drive limits when schema values are still at their defaults (0)
    if (this.MinPos === 0 && this.MaxPos === 0) {
      // Both zero means no explicit values were set in extras — use drive limits
      this.MinPos = drive.UseLimits ? drive.LowerLimit : 0;
      this.MaxPos = drive.UseLimits ? drive.UpperLimit : 100;
    } else {
      // Apply per-field fallbacks: zero means "use drive default"
      if (this.MinPos === 0 && drive.UseLimits) this.MinPos = drive.LowerLimit;
      if (this.MaxPos === 0 && drive.UseLimits) this.MaxPos = drive.UpperLimit;
    }

    // Speed fallback: 0 or schema default (100) with no explicit extras → use drive's TargetSpeed
    if (this.Speed === 0) {
      this.Speed = drive.TargetSpeed;
    }

    // Validation: a target range outside the drive's travel limits can never be
    // reached — the drive clamps at the limit, the tolerance check (0.01) never
    // fires, and the behavior deadlocks waiting for a position that cannot
    // exist. Targets are clamped at pick time (see update()); warn so the
    // author fixes the range at the source.
    if (drive.UseLimits && (this.MinPos < drive.LowerLimit || this.MaxPos > drive.UpperLimit)) {
      console.warn(
        `[Drive_ErraticPosition] "${drive.name}": MinPos/MaxPos (${this.MinPos}…${this.MaxPos}) ` +
        `exceed the drive limits (${drive.LowerLimit}…${drive.UpperLimit}) — ` +
        'targets are clamped to the limits',
      );
    }

    // SignalEnable is already resolved to a string address (or null) by resolveComponentRefs()
    if (this.SignalEnable) {
      this.signalStore = context.signalStore;
      debug('loader', `  Drive_ErraticPosition "${drive.name}": SignalEnable="${this.SignalEnable}"`);
    }

    // Register self as a drive behavior so drive.update() calls our update()
    drive.driveBehaviors.push(this);

    debug('loader',
      `  Drive_ErraticPosition "${drive.name}": ` +
      `min=${this.MinPos} max=${this.MaxPos} speed=${this.Speed} ` +
      `iterate=${this.IterateBetweenMaxAndMin}`
    );
  }

  /**
   * Forget the target this behavior was driving towards (plan-492 R1).
   *
   * A host that parks an axis by taking the behavior out of
   * `drive.driveBehaviors` and calling `drive.stop()` leaves `driving === true`
   * and `destPos` at a position the drive will now never reach: re-attaching
   * the behavior would enter `update()` on the "still driving" branch and wait
   * forever for an arrival that cannot happen. `resume()` puts the behavior
   * back into its "pick a new target on the next tick" state WITHOUT moving the
   * drive, so the axis carries on from wherever it was stopped.
   *
   * Additive and unused by the production path — nothing in the viewer detaches
   * a drive behavior; the cell-matrix benchmark does, to switch motion modes
   * without a rebuild.
   */
  resume(): void {
    this.driving = false;
    this.movingToZero = false;
  }

  /** Whether the enable signal is currently true (or no signal = always enabled) */
  private get isEnabled(): boolean {
    if (!this.SignalEnable || !this.signalStore) return true;
    return this.signalStore.getBoolByPath(this.SignalEnable);
  }

  /** Clamp a target position into the drive's travel limits. A target outside
   *  them is unreachable (the drive clamps at the limit, `destPos` is never
   *  reached within tolerance) and would deadlock the behavior forever. */
  private clampToDriveLimits(value: number): number {
    const drive = this.drive;
    if (!drive || !drive.UseLimits) return value;
    return Math.min(Math.max(value, drive.LowerLimit), drive.UpperLimit);
  }

  /** Call every fixed timestep - picks targets and checks arrival */
  update(_dt: number) {
    // Guard: drive must be resolved by init()
    if (!this.drive) return;

    // Skip if drive is in positionOverwrite mode (controlled by recording)
    if (this.drive.positionOverwrite) return;

    // Handle SignalEnable: when disabled, return to zero and stop.
    // Zero is clamped too — with limits like 10…40 a bare 0 is unreachable.
    if (!this.isEnabled) {
      const zeroPos = this.clampToDriveLimits(0);
      if (Math.abs(this.drive.currentPosition - zeroPos) > this.tolerance && !this.movingToZero) {
        // Start moving back to zero
        this.drive.stop();
        this.driving = false;
        this.movingToZero = true;
        this.drive.targetSpeed = this.Speed;
        this.drive.startMove(zeroPos);
        return;
      }

      if (this.movingToZero) {
        // Check if reached zero
        if (Math.abs(this.drive.currentPosition - zeroPos) <= this.tolerance) {
          this.movingToZero = false;
          this.driving = false;
          this.drive.stop();
          this.drive.currentPosition = zeroPos;
          this.drive.applyToNode();
        }
        return;
      }

      // Already at zero and disabled — do nothing
      return;
    }

    // Signal re-enabled: cancel return-to-zero if active
    if (this.movingToZero) {
      this.movingToZero = false;
      this.driving = false;
      this.drive.stop();
    }

    // Pick new target when not driving. The effective range is the authored
    // MinPos/MaxPos clamped into the drive limits — an unclamped target outside
    // them is unreachable and parks the axis forever (see clampToDriveLimits).
    if (!this.driving) {
      this.drive.targetSpeed = this.Speed;
      const min = this.clampToDriveLimits(this.MinPos);
      const max = this.clampToDriveLimits(this.MaxPos);

      if (!this.IterateBetweenMaxAndMin) {
        // Random position between min and max
        this.drive.targetPosition = min + (this.random ? this.random() : Math.random()) * (max - min);
      } else {
        // Toggle between min and max (compared against the CLAMPED max — the
        // authored MaxPos may sit outside the limits and is then never reached)
        if (Math.abs(this.drive.currentPosition - max) <= this.tolerance) {
          this.drive.targetPosition = min;
        } else {
          this.drive.targetPosition = max;
        }
      }

      this.drive.startMove();
      this.driving = true;
      this.destPos = this.drive.targetPosition;
    }

    // Check if target reached
    if (
      this.driving &&
      Math.abs(this.drive.currentPosition - this.destPos) <= this.tolerance
    ) {
      this.driving = false;
    }
  }
}

// Register schema so rv-extras-validator auto-derives CONSUMED fields
registerComponentSchema('Drive_ErraticPosition', RVErraticDriver.schema, {
  bake: 'chunk', // sits on the Drive node it extends — moves with it (plan-753 §2.3)
  authorable: true, // addable in the asset editor on a node that carries a Drive
  ui: { badge: '#29b6f6' },
});
