// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
//
// Physics-zone handover constants (plan-276), fixed empirically by the
// Phase-0 spike `tests/physics-spike-handover.test.ts` (real Rapier 0.19.3
// WASM, 60 Hz fixed timestep). Public module — MUST NOT import Rapier
// (the provider is private and its npm dependency is out-of-band, § 2.8).

/**
 * Linear-velocity threshold (m/s) below which a dynamic body counts as
 * "at rest" for the physics→kinematic handover (F7).
 *
 * Spike measurement (0.4 m drop with 0.5 m/s belt velocity, default friction,
 * restitution 0): after touchdown |linvel| collapses from ~2.8 m/s to <0.01 m/s
 * within ~4 ticks; thresholds 0.005 and 0.01 fired on identical ticks, so the
 * choice is not sensitive in this range. 0.01 m/s (0.17 mm per tick at 60 Hz —
 * visually stationary) keeps headroom over solver noise without delaying the
 * handover. No tested threshold (up to 0.05) ever fired mid-flight or at impact.
 */
export const PHYSICS_SETTLE_LIN_VEL = 0.01; // m/s

/**
 * Number of CONSECUTIVE ticks |linvel| must stay below
 * {@link PHYSICS_SETTLE_LIN_VEL} before a body counts as settled.
 *
 * Spike measurement: with 10 frames the detector fires ~13 ticks (~0.22 s)
 * after touchdown — 5 frames would only save ~5 ticks but is less robust
 * against contact rattling in multi-body/stacking scenes (the spike covers the
 * single-body best case); 15 frames adds latency without extra safety. All
 * combinations fired well within 60 ticks of touchdown and never during flight.
 */
export const PHYSICS_SETTLE_FRAMES = 10; // consecutive ticks AT 60 Hz

/**
 * Settle window in SIMULATION TIME (s): {@link PHYSICS_SETTLE_FRAMES} ticks of the
 * 60 Hz spike step (plan-2330 Phase 3b). The settle detector counts ticks, so the
 * tick count is derived from the real loop step with {@link physicsSettleTicks} —
 * at 1000 Hz ten ticks would be 10 ms instead of the measured ~0.17 s.
 */
export const PHYSICS_SETTLE_SECONDS = PHYSICS_SETTLE_FRAMES / 60; // s

/**
 * Consecutive calm ticks that make up {@link PHYSICS_SETTLE_SECONDS} at the step
 * `dt` (s). Exactly {@link PHYSICS_SETTLE_FRAMES} at 60 Hz; at least one tick.
 */
export function physicsSettleTicks(dt: number): number {
  if (!(dt > 0)) return PHYSICS_SETTLE_FRAMES;
  return Math.max(1, Math.round(PHYSICS_SETTLE_SECONDS / dt));
}

/**
 * Maximum angle (degrees) between the body-local up axis and world up for a
 * settled MU to return to the kinematic pipeline (F7). Bodies beyond the
 * tolerance stay physicsOwned and remain lying (v1 semantics).
 *
 * Spike validation: a cube resting on a 30° ramp measures 30.49°, a cube
 * resting flat measures 0.00° — 25° separates both states with >5° margin.
 */
export const PHYSICS_UPRIGHT_TOLERANCE_DEG = 25; // degrees (F7)

/**
 * DEFAULT physics timestep (s): the loop's default 60 Hz step. It is NOT
 * necessarily the step the loop runs (plan-2330 Phase 3b): the providers follow the dt the loop passes to `step(dt)` — Rapier
 * writes it to `world.timestep` whenever it changes, Box2D steps with it. This
 * value only seeds a world before its first step and backs test fixtures.
 */
export const PHYSICS_FIXED_DT = 1 / 60; // s

// ── Zone robustness (plan-428) ──────────────────────────────────────────────

/**
 * Thickness (m) of the automatic floor plate under the SYNTHETIC WholeScene
 * zone. A real thickness (not a zero-height plane) is mandatory: rapier3d has
 * no half-space collider, and a paper-thin static box is tunnelled by fast
 * bodies. 5 cm is well above the per-tick travel of a body falling at the
 * scene's typical drop heights at 60 Hz.
 */
export const PHYSICS_FLOOR_THICKNESS = 0.05; // m

/**
 * x/z margin (m) the floor plate extends BEYOND the scene AABB, so an MU that
 * leaves the model footprint sideways still lands on the plate instead of
 * dropping past its edge into the RemoveBelowY guard.
 */
export const PHYSICS_FLOOR_MARGIN = 0.5; // m

/**
 * An implicit static box is DISCARDED when its extent reaches this fraction of
 * the scene extent in at least TWO comparable axes (see
 * {@link PHYSICS_SCENE_AXIS_EPSILON}). Broken CAD collider scales produce
 * scene-filling boxes that every MU spawns inside — Rapier's depenetration then
 * shoots the body out at several m/s. Legitimate large geometry (a modelled
 * hall floor) spans the scene in at most one axis pair with real thickness, so
 * 0.9 discriminates without touching authored colliders.
 */
export const PHYSICS_STATIC_BOX_MAX_SCENE_FRACTION = 0.9;

/**
 * A scene axis only counts as COMPARABLE for the oversize guard when its extent
 * is finite and greater than this epsilon (m). Empty (`Box3.empty()`) or planar
 * bounding boxes would otherwise make every box look scene-spanning — with
 * fewer than two comparable axes the guard fails OPEN (box is registered).
 */
export const PHYSICS_SCENE_AXIS_EPSILON = 0.001; // m

// ── Moving colliders & contact loads (plan-467) ─────────────────────────────

/**
 * Maximum number of vertices fed into `ColliderDesc.convexHull()` for a
 * MeshCollider part (plan-467 F2). CAD meshes routinely carry >10k vertices and
 * parry's hull cost grows steeply with vertex count (~27 ms at 1000 points),
 * while the hull itself is built ONCE per zone build — the cap keeps a
 * pathological model from stalling the build.
 *
 * Decimation is a uniform STRIDE over the vertex buffer, so the result is a
 * SUBSET of the true hull: a slightly smaller shape, never a larger one. An
 * under-estimated collider lets an MU approach a millimetre closer; an
 * over-estimated one would push it away through thin air.
 */
export const PHYSICS_HULL_MAX_POINTS = 512;

/**
 * Contact loads below this magnitude (N) are treated as zero and never reported
 * (plan-467 F6). Rapier's solver leaves sub-newton impulse noise on resting
 * contacts; without a floor every kinematic body would report a permanent
 * jitter load and the "External load" row in the mechanism panel would never
 * settle. 0.05 N is ~0.5 % of the weight of the 1 kg reference MU.
 */
export const PHYSICS_CONTACT_FORCE_THRESHOLD_N = 0.05;

/**
 * Mass (kg) of a dynamic MU when neither the MU (`PhysicsMassKg` extras) nor
 * its zone (`muMassKg`) says otherwise (plan-467 F16).
 *
 * A mass is MANDATORY: Rapier derives mass from collider DENSITY, which gives
 * the standard 0.2 m demo cube 8 g — a payload three orders of magnitude too
 * light to show up in a drive-sizing chart. 1 kg is the neutral, recognisable
 * unit value; authored masses always win.
 */
export const PHYSICS_DEFAULT_MU_MASS_KG = 1;

/**
 * Soft-CCD look-ahead (m) of a dynamic MU when its zone does not say otherwise
 * (plan-2219, `WebPhysicsZone.SoftCcdPrediction`; keep equal to the rv-ODT default).
 *
 * Rapier 0.20 does not sweep a slow/resting body against a fixed one, so a small
 * falling part can step through a thin floor (measured: 26 mm cube onto a 15 mm
 * floor, 20 of 300 drops tunnel). 30 mm of speculative contact closes that
 * (0 of 300) at a cost of one WASM call per body creation.
 */
export const PHYSICS_DEFAULT_SOFT_CCD_PREDICTION_M = 0.03;

/** Upper bound (m) of `WebPhysicsZone.SoftCcdPrediction` (rv-ODT `maximum`). The inspector clamps at the
 *  input; the provider clamps again, because a GLB or an MCP write can carry any number (plan-2219). */
export const PHYSICS_MAX_SOFT_CCD_PREDICTION_M = 0.2;
