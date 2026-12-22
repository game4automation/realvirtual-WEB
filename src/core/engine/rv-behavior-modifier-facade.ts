// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Neutral behaviour modifiers — the core seam (plan-2590 §2.4).
 *
 * A modifier changes one link of a component's functional chain without
 * touching its authored configuration or its signals: a coil that does not
 * see its command, a valve that keeps its position, an end switch that
 * switches early, never, or whose line is open, a slower stroke.
 *
 * The core holds only what a component needs to ACT on a modifier: the data
 * type of the combined (effective) modifier and a small synchronous
 * capability on the PluginContext (plugins 1) that hands one effective record
 * to a component and releases everything this plugin context handed out.
 * Who owns a modifier, how several owners combine (R3-4), preparation and
 * batching live with the feature that installs modifiers (the on-demand
 * `training-faults` body, tier-boundary 7). The core knows no fault component.
 *
 * A component without a modifier receives `null` and behaves exactly as
 * before (bit-identical).
 */

/** Solenoid coils of a valve. */
export type BehaviorCoil = 'Out' | 'In';
/** End-position feedback slots. The alias pairs IsOut/IsMax and IsIn/IsMin are separate slots. */
export type BehaviorSlot = 'IsMax' | 'IsMin' | 'IsOut' | 'IsIn';
/** Stroke direction: `Out` = towards MaxPos, `In` = towards MinPos. */
export type BehaviorDirection = 'Out' | 'In' | 'Both';

/** The combined modifier of one component, as applied to it. */
export interface EffectiveBehaviorModifier {
  readonly speedFactorOut: number;
  readonly speedFactorIn: number;
  readonly coilGateOut: boolean;
  readonly coilGateIn: boolean;
  readonly freezeValve: boolean;
  /** Per slot: the offset in mm (positive = switches earlier), or null when the slot is not shifted. */
  readonly slotOffsetMm: Readonly<Record<BehaviorSlot, number | null>>;
  /** Per slot: true = the line is open, the electrical state reads false. */
  readonly slotGate: Readonly<Record<BehaviorSlot, boolean>>;
}

/** A component that accepts behaviour modifiers. */
export interface BehaviorModifierTarget {
  /**
   * Apply the combined modifier, or remove it with null. The record may be a
   * live record its owner recombines in place on later changes, so the
   * component copies what it compares against later. Returns false when the
   * component no longer accepts a modifier (disposed).
   */
  applyBehaviorModifier(modifier: EffectiveBehaviorModifier | null): boolean;
}

export function isBehaviorModifierTarget(value: unknown): value is BehaviorModifierTarget {
  return !!value && typeof (value as Partial<BehaviorModifierTarget>).applyBehaviorModifier === 'function';
}

/** Plugin-facing capability (`PluginContext.behaviorModifiers`). Synchronous. */
export interface BehaviorModifierCapability {
  /**
   * Apply `effective` to a component (null removes it). False when the
   * component accepts no modifier. A repeated call for the same component
   * allocates nothing.
   */
  apply(component: object, effective: EffectiveBehaviorModifier | null): boolean;
  /**
   * Reserve the component's entry without touching it (outside the fixed step),
   * so its first `apply` allocates nothing. False when it accepts no modifier.
   */
  prepare(component: object): boolean;
  /**
   * Final release (target removed, owner gone): remove a modifier it still
   * carries and forget the component. Switching off for now is `apply(c, null)`.
   */
  release(component: object): void;
  /** Remove every modifier this plugin context applied (deactivation, model clear, dispose). */
  clearAll(): void;
}

/**
 * Capability of one plugin context. It remembers which components it handed a
 * modifier, so `clearAll` releases exactly those (two viewers never release
 * each other's). The entry of a component is updated in place, so switching a
 * modifier on and off repeatedly allocates nothing; entries are dropped by
 * `release`, `clearAll` and when a component reports it no longer accepts one,
 * so no removed component stays referenced.
 */
export function createBehaviorModifierCapability(): BehaviorModifierCapability {
  /** Component → whether it currently carries a modifier from this context. */
  const held = new Map<object, boolean>();
  const apply = (component: object, effective: EffectiveBehaviorModifier | null): boolean => {
    if (!isBehaviorModifierTarget(component)) return false;
    if (!component.applyBehaviorModifier(effective)) { held.delete(component); return false; }
    held.set(component, effective !== null);
    return true;
  };
  return {
    apply,
    prepare: component => {
      if (!isBehaviorModifierTarget(component)) return false;
      if (!held.has(component)) held.set(component, false);
      return true;
    },
    release: component => {
      const active = held.get(component);
      held.delete(component);
      if (active) (component as BehaviorModifierTarget).applyBehaviorModifier(null);
    },
    clearAll: () => {
      if (held.size === 0) return;
      const carrying: object[] = [];
      for (const [component, active] of held) if (active) carrying.push(component);
      held.clear();
      for (const component of carrying) (component as BehaviorModifierTarget).applyBehaviorModifier(null);
    },
  };
}
