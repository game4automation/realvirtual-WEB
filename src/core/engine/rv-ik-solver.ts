// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-ik-solver.ts — Public interface + registry for the interactive IK solver.
 *
 * The actual analytical solver is a PROTECTED, closed-source artifact (Rust →
 * WASM, plan-212) that ships only in licensed builds. The private side registers
 * a provider here; when absent (open-source / unlicensed build) the tier is
 * `'none'` (and `available` is false) and the viewer falls back to AxisPos replay
 * (no interactive re-solving).
 *
 * Capability tier (plan-233 §2.4): `'none'` (replay-only) → `'free'` (Pieper, ONE
 * live-solving robot) → `'pro'` (+ non-spherical Cobot solver, unlimited robots,
 * blending). Solver availability is `tier !== 'none'`.
 *
 * Frame contract (plan-772 F5/F7 — the old wording here claimed ONE frame and
 * "exact parity on clean targets", which was true only by accident): pos/quat
 * describe the desired TCP pose in the robot's LOCAL frame, in meters. Robot
 * callers and the raw Pieper provider have separately named frame contracts:
 *
 * - {@link IKSolveFrame} `'chain'` — glTF/three orientation, the frame
 *   `RVRobotIK.getJointChain()` derives from the scene graph. Both robot solve
 *   routes accept this frame. `solvePieperForRobot` prepares the core input.
 * - `'unity'` — the raw Pieper provider input. Only the Pieper helper applies
 *   this mirror, or the measured adapter's canonical OPW mapping.
 *
 * {@link targetPoseInBase} takes the frame explicitly; {@link solveFrameFor}
 * reports 'chain' for every robot-level solve, including stored Unity OPW fallback.
 *
 * A verified chain adapter overrides serialized OPW geometry at runtime. All
 * Pieper slots must close against the chain FK before selection (plan-2305).
 */

import { Matrix4, Vector3, Quaternion } from 'three';
import { type AxisAngleDrive } from './rv-axis-angle-utils';
import { normalizedSolution, solutionDistanceSq, type SolutionAxisKinds } from './rv-ik-solution-utils';
import { mirrorPositionGltfUnity, mirrorQuaternionGltfUnity } from './rv-coordinate-utils';
import type { RVRobotIK } from './rv-robot-ik';
import { chainPoseToPieperInput, unityFlangePoseToPieperInput, pieperAnglesToDrives, type OpwAdapter } from './rv-opw-adapter';
import { isScaraChain } from './rv-robot-chain';
import { chainFk, createChainFkResult, orientationErrorDeg, positionErrorMm, quatRotate, type Vec3, type Quat, type RobotPose } from './rv-robot-fk';
import type { ExternalSolveRequest, ExternalSolveRaw } from './rv-ik-external-types';

/** Ortho-parallel-wrist kinematic parameters (serialized in rv_extras as RobotIK). */
export interface OpwParams {
  a1: number; a2: number; b: number;
  c1: number; c2: number; c3: number; c4: number;
  elbowInUnityX: boolean;
  /** Tool offset in robot-local meters. */
  toolOffset: [number, number, number];
}

/** One IK configuration: N joint values (degrees for R, mm for P) + reachability flag. */
export interface IKSolution {
  angles: number[];
  reachable: boolean;
}

/**
 * Solver capability tier (plan-233 §2.4, plan-231 Phase 0):
 * - `'none'` — no solver loaded (open-source / unlicensed): replay-only, no live re-solve.
 * - `'free'` — Pieper analytical solver loaded; ONE live-solvable robot, no Cobot, no blending.
 * - `'pro'`  — Pieper + non-spherical Cobot solver loaded; unlimited robots, blending allowed.
 *
 * (Phase 0/1 ship `'none'`/`'free'` only; `'pro'` arrives with the Cobot WASM in plan-233 Phase 2.)
 */
export type IKTier = 'none' | 'free' | 'pro';

/**
 * Per-axis kinematic chain for the numerical Cobot solver (plan-233 §3.1).
 * Derived from the loaded robot's axis node tree. Phase 0/1 only declares the
 * type so `solveCobot`'s signature is stable; no chain extraction happens yet.
 */
export interface JointChainParams {
  /** Runtime provenance: analytic Cobot starts must use the measured tool chain. */
  toolTcp?: true;
  axisHomePos: Float64Array;   // 6×3 — home local position per axis [m]
  axisHomeRot: Float64Array;   // 6×4 — home local rotation (quat x,y,z,w) per axis
  axisDir: Float64Array;       // 6×3 — rotation-axis direction (unit) per axis
  tcpLocalOffset: [number, number, number];        // TCP rel. axis 5 [m]
  tcpLocalRot: [number, number, number, number];   // quat x,y,z,w
  jointLimits?: { lower: Float64Array; upper: Float64Array }; // 6× [deg]
  /** Runtime-only inverse of the Unity target/ABI conversion. The
   * physical axis frames stay unchanged; only chainFk's effective TCP changes. */
  pieperFlange?: { baseFromChain: RobotPose; flangeToOpw: RobotPose; toolOffsetUnity: Vec3 };
}

/** Joint values use degrees for revolute axes and physical millimetres for prismatic axes. */
export type IKAxisKind = 'R' | 'P';

export interface SerialChainParams extends JointChainParams {
  axisHomePos: Float64Array; // N x 3, base-local chain units
  axisHomeRot: Float64Array; // N x 4, local home quaternions
  axisDir: Float64Array; // N x 3, local signed unit directions
  jointLimits?: { lower: Float64Array; upper: Float64Array }; // degrees for R, mm for P
  axisCount: number;
  /** 0 = revolute, 1 = prismatic. */
  axisKind: Uint8Array;
  /** Base-local chain units per physical mm, refreshed from current world matrices. */
  linearChainUnitsPerMm: Float64Array;
}

export function isSerialChain(chain: JointChainParams | null): chain is SerialChainParams {
  return !!chain && 'axisKind' in chain;
}

/** Optional tuning for the Cobot NR/DLS solve (plan-233 §3.1). Defaults = Burst defaults. */
export interface CobotSolveOpts {
  nrMaxIterations?: number;
  nrTolerance?: number;
  nrAngularWeight?: number;
  nrOrientationTolerance?: number;
  numMirrorSeeds?: number;
  numHaltonSeeds?: number;
  warmStart?: Float64Array;
  /** OPW parameters feeding the analytic Pieper cold-start inside the Cobot
   *  solve (plan-233 §3.2, IN offsets 99..109). Strongly recommended: without
   *  them the solver only explores mirrored/Halton seeds (weaker convergence). */
  opw?: OpwParams;
}

/** Implemented by the protected WASM provider (private). */
export interface IKSolverProvider {
  /** rv_ik_version; absent/null (not loaded yet) defaults to the current ABI version 3. */
  readonly version?: number | null;
  /** Capability tier of this provider (drives `available`, Cobot routing, limits). */
  readonly tier: IKTier;
  /** Max number of robots that may live-solve concurrently (free=1, pro=∞). */
  readonly maxRobots: number;
  /** True when continuous blending between targets may run (pro-only; plan-231 Phase 3). */
  readonly canBlend: boolean;
  /** Returns up to 8 analytical solutions for the given robot-local TCP pose. */
  solvePieper(
    params: OpwParams,
    pos: [number, number, number],
    quat: [number, number, number, number],
  ): IKSolution[];
  /**
   * Returns numerical solutions for a non-spherical (Cobot) wrist — pro tier only.
   * Optional: absent on free providers; the registry guards with `?.`.
   * (Phase 2 implements the real solve; in Phase 0/1 the provider stub returns [].)
   */
  solveCobot?(
    chain: JointChainParams,
    pos: [number, number, number],
    quat: [number, number, number, number],
    opts?: CobotSolveOpts,
  ): IKSolution[];
  /** Optional serial-chain solver, available in both free and pro tiers. */
  solveChain?(
    chain: SerialChainParams,
    pos: [number, number, number],
    quat: [number, number, number, number],
    opts?: CobotSolveOpts,
  ): IKSolution[];
  /** Optional external-axis solve (plan-2397); absent on artifacts without `rv_ik_solve_external`. */
  solveExternal?(request: ExternalSolveRequest): ExternalSolveRaw;
  /** False when the loaded artifact lacks the external-axis export although the method exists; absent = capable. */
  readonly externalReady?: boolean;
  /** Optional: NR iterations of the last Pieper/Cobot solve (additive `rv_ik_last_iterations`); absent on older artifacts. */
  lastIterations?(): number;
}

class IKSolverRegistry {
  private provider: IKSolverProvider | null = null;
  /**
   * Per-robot live-solve claims (plan-233 §11-A3). The registry is a module
   * singleton with no robot identity, so a global flag would also block robot #1
   * once a second robot loads. Instead each robot "claims" a live-solve slot by a
   * stable key (its node uuid); the first `maxRobots` keys win and keep solving,
   * any further robot is denied and falls back to AxisPos replay. The set is reset
   * on model clear (resetLiveSolveClaims) so a 1→2→1 scene change re-frees solving.
   */
  private readonly liveSolveClaims = new Set<string>();
  private readonly providerListeners = new Set<() => void>();
  private _registrationRevision = 0;

  /** An async loader may publish only if nobody replaced the registry meanwhile. */
  get registrationRevision(): number { return this._registrationRevision; }

  /** Cold lifecycle notification; never called from a solve. */
  onProviderChanged(listener: () => void): () => void {
    this.providerListeners.add(listener);
    return () => { this.providerListeners.delete(listener); };
  }

  /** Register the protected solver provider (called from the private side).
   *  Pass `null` to unregister (back to the open-source `tier='none'` state). */
  register(provider: IKSolverProvider | null): void {
    this.provider = provider;
    this._registrationRevision++;
    for (const listener of [...this.providerListeners]) {
      try { listener(); }
      catch (err) { console.error('[ik-solver] provider listener failed:', err); }
    }
  }

  /** Capability tier — `'none'` when no provider is registered (open-source/replay). */
  get tier(): IKTier {
    return this.provider?.tier ?? 'none';
  }

  get version(): number { return this.provider?.version ?? 3; }

  /** Max concurrently live-solvable robots; 0 when no solver is loaded. */
  get maxRobots(): number {
    return this.provider?.maxRobots ?? 0;
  }

  /** Whether continuous blending may run (pro-only; false without a solver). */
  get canBlend(): boolean {
    return this.provider?.canBlend ?? false;
  }

  /** True for either live solver tier. */
  get available(): boolean {
    return this.tier !== 'none';
  }

  /** True when a Cobot (non-spherical) solver is present (pro tier). */
  get canSolveCobot(): boolean {
    return this.tier === 'pro' && typeof this.provider?.solveCobot === 'function';
  }

  get canSolveChain(): boolean {
    return this.available && typeof this.provider?.solveChain === 'function';
  }

  /** True when the loaded core offers the external-axis solve (plan-2397; Cobot kernels additionally need the pro tier). */
  get canSolveExternal(): boolean {
    return this.available && typeof this.provider?.solveExternal === 'function' && this.provider.externalReady !== false;
  }

  /** Raw external-axis solve in solver space; null without a capable provider. */
  solveExternal(request: ExternalSolveRequest): ExternalSolveRaw | null {
    return this.canSolveExternal ? this.provider!.solveExternal!(request) : null;
  }

  /** NR iterations of the last Pieper/Cobot solve, or null when the artifact has no counter. */
  get lastIterations(): number | null {
    return typeof this.provider?.lastIterations === 'function' ? this.provider.lastIterations() : null;
  }

  solveChain(chain: SerialChainParams, pos: Vec3, quat: Quat, opts?: CobotSolveOpts): IKSolution[] | null {
    return this.canSolveChain ? this.provider!.solveChain!(chain, pos, quat, opts) : null;
  }

  /**
   * Per-robot live-solve gate (plan-233 §11-A3). Returns true if `robotKey` may
   * live-solve under the current `maxRobots` limit. Idempotent: a key that already
   * holds a claim always returns true (so the same robot keeps solving across
   * frames). A new key is admitted only while fewer than `maxRobots` claims exist.
   * `tier==='none'` → always false (no solver). Reset via resetLiveSolveClaims().
   */
  claimLiveSolve(robotKey: string): boolean {
    if (this.tier === 'none') return false;
    if (this.liveSolveClaims.has(robotKey)) return true;
    if (this.liveSolveClaims.size >= this.maxRobots) {
      // Minimal, non-blocking "Pro" hint (no UI rebuild in Phase 1, §11/Free-limit).
      // TODO(plan-231 Phase 4): surface a dismissible "Pro" badge in the IK edit UI.
      console.info(
        `[ik-solver] Free tier allows ${this.maxRobots} live-solving robot(s); ` +
        `additional robot falls back to AxisPos replay (Pro lifts this limit).`,
      );
      return false;
    }
    this.liveSolveClaims.add(robotKey);
    return true;
  }

  /** Queries inspect the budget without reserving another robot's slot. */
  wouldGrantLiveSolve(key: string): boolean {
    return this.tier !== 'none' && (this.liveSolveClaims.has(key) || this.liveSolveClaims.size < this.maxRobots);
  }
  hasLiveSolveClaim(key: string): boolean { return this.liveSolveClaims.has(key); }
  liveSolveClaimKeys(): string[] { return [...this.liveSolveClaims].sort(); }

  /** Release a single robot's live-solve claim (e.g. robot removed from scene). */
  releaseLiveSolve(robotKey: string): void {
    this.liveSolveClaims.delete(robotKey);
  }

  /** Drop all live-solve claims — called on model clear / scene switch (§11-A3-Reset). */
  resetLiveSolveClaims(): void {
    this.liveSolveClaims.clear();
  }

  /** Solve, or null when no solver is available (→ replay-only fallback). */
  solvePieper(
    params: OpwParams,
    pos: [number, number, number],
    quat: [number, number, number, number],
  ): IKSolution[] | null {
    return this.tier !== 'none' ? (this.provider?.solvePieper(params, pos, quat) ?? null) : null;
  }

  /**
   * Solve a non-spherical wrist via the Cobot solver — pro tier only.
   * Returns null when no Cobot solver is present (free/none) → caller routes to
   * Pieper or replay. (Phase 0/1: always null, since no pro WASM exists yet.)
   */
  solveCobot(
    chain: JointChainParams,
    pos: [number, number, number],
    quat: [number, number, number, number],
    opts?: CobotSolveOpts,
  ): IKSolution[] | null {
    if (!this.canSolveCobot || !this.provider?.solveCobot) return null;
    return this.provider.solveCobot(chain, pos, quat, opts);
  }

  /**
   * Pick the solution closest to the reference joint angles (L2, with 360°
   * unwrap per axis) — mirrors RobotIK's default selection. Returns null if
   * none reachable.
   *
   * Pass `limitDrives` (the rig's axis drives, in axis order) to also drop the
   * configurations the joint limits refuse — plan-772 Phase 5. The solvers are
   * given no limits, so "reachable" only says the geometry closes; without this
   * argument a branch that violates a limit can be selected while an admissible
   * one sits next to it. A caller that holds the drives should always pass them;
   * the argument is optional only because a pure solver test has no rig.
   * Such callers can supply `axisKinds` explicitly for a mixed R/P chain.
   */
  selectClosest(
    solutions: IKSolution[],
    reference: number[],
    limitDrives?: readonly AxisAngleDrive[],
    axisKinds?: SolutionAxisKinds,
  ): number[] | null {
    let best: number[] | null = null;
    let bestErr = Infinity;
    for (const s of solutions) {
      if (!s.reachable) continue;
      // Admissibility is a hard gate, not a penalty term: a configuration the
      // rig cannot hold is not a worse choice, it is not a choice.
      const normalized = normalizedSolution([s.angles], 0, reference, limitDrives ?? []);
      if (!normalized) continue;
      const err = solutionDistanceSq(s.angles, reference, axisKinds ?? limitDrives);
      if (err < bestErr) { bestErr = err; best = normalized; }
    }
    return best;
  }
}

/** Singleton IK solver registry. */
export const ikSolverRegistry = new IKSolverRegistry();

// Reusable temps for targetPoseInBase (single-threaded; not reentrant).
const _poseMat = new Matrix4();
const _posePos = new Vector3();
const _poseQuat = new Quaternion();
const _poseScl = new Vector3();

/**
 * Which frame a target pose has to be expressed in — see the frame contract in
 * this file's header. `'chain'` is the glTF frame the derived joint chain lives
 * in; `'unity'` is the serialized OPW frame the Pieper core works in.
 */
export type IKSolveFrame = 'chain' | 'unity';

/**
 * Both robot-level solvers now accept the chain TCP frame. Cobot routing is
 * unchanged; Pieper converts inside solvePieperForRobot, AFTER LIN interpolation.
 * Arguments remain for callers reporting the frame of a particular robot.
 */
export function solveFrameFor(
  _wristType: 'Spherical' | 'NonSpherical',
  _jointChain: JointChainParams | null,
): IKSolveFrame {
  return 'chain';
}

const _pieperPos: Vec3 = [0, 0, 0];
const _pieperQuat: Quat = [0, 0, 0, 1];
const _pieperFk = createChainFkResult();
const _pieperPrep = {} as PieperPrep;

// The f32 core at wrist singularities can leave ~0.034 mm / 0.02 deg error.
export const PIEPER_FK_POSITION_TOLERANCE_MM = 0.1;
export const PIEPER_FK_ORIENTATION_TOLERANCE_DEG = 0.1;

/** Report the same effective adapter/fallback decision used by the solve. */
export function opwFrameReport(robot: Pick<RVRobotIK, 'getOpwAdapter' | 'getOpwAdapterRejection'>): string {
  const adapter = robot.getOpwAdapter();
  if (!adapter) return `adapter rejected: ${robot.getOpwAdapterRejection() ?? 'joint chain unavailable'}`;
  return `OPW frame: adapter verified, max ${adapter.verifiedMaxErrMm.toFixed(6)} mm / ${adapter.verifiedMaxErrDeg.toFixed(6)} deg`;
}

/**
 * Everything the Pieper entry points share before and after the core call (plan-2397: one preparation
 * for solvePieperForRobot and the external-axis entry).
 */
export interface PieperPrep {
  /** Reference chain every returned slot must close against. */
  chain: JointChainParams;
  adapter: OpwAdapter | null;
  /** True when a measured adapter drives the pose and angle mapping. */
  measured: boolean;
  /** OPW parameters handed to the core. */
  params: OpwParams;
  toolOffset: Vec3;
  /** Drive offsets for the stored Unity OPW model. */
  unityDrives: ReturnType<RVRobotIK['getAxisDrives']> | null;
}

/** A tool requires the verified chain mapping on every analytical entry. */
export function pieperToolTcpRefusal(robot: RVRobotIK): 'tool-tcp-solver-unsupported' | null {
  if (!robot.hasToolTcp()) return null;
  const chain = robot.getPieperJointChain();
  const adapter = chain && robot.getOpwAdapter();
  return adapter ? null : 'tool-tcp-solver-unsupported';
}

/**
 * Preparation; null when no analytical answer can pass the FK guard (same refusals as before). The hot path
 * passes a caller-owned `out` so a solve allocates nothing; cold callers may omit it.
 */
export function preparePieperRobot(robot: RVRobotIK, out?: PieperPrep): PieperPrep | null {
  // Only a measured adapter has a verified tool mapping.
  if (pieperToolTcpRefusal(robot)) return null;
  const chain = robot.getPieperJointChain();
  // Without a reference chain no analytical answer can pass the mandatory guard.
  if (!chain) return null;
  const adapter = robot.getOpwAdapter();
  const params = adapter?.params ?? robot.getOpwParams();
  if (!params) return null;
  if (!Number.isFinite(params.a1) || !Number.isFinite(params.a2) || !Number.isFinite(params.b)
      || !Number.isFinite(params.c1) || !Number.isFinite(params.c2) || !Number.isFinite(params.c3)
      || !Number.isFinite(params.c4)) return null;
  const toolOffset = chain.pieperFlange?.toolOffsetUnity ?? params.toolOffset;
  for (let i = 0; i < 3; i++) if (!Number.isFinite(toolOffset[i])) return null;
  const measured = adapter !== null;
  const prep = out ?? ({} as PieperPrep);
  prep.chain = chain; prep.adapter = adapter; prep.measured = measured; prep.params = params;
  prep.toolOffset = toolOffset; prep.unityDrives = measured ? null : robot.getAxisDrives();
  return prep;
}

/** Base-local chain TCP pose -> the pose the Pieper core reads (affine in the position for a fixed orientation). */
export function pieperPoseIn(prep: PieperPrep, posChain: Vec3, quatChain: Quat, outPos: Vec3, outQuat: Quat): void {
  if (prep.adapter) {
    if (prep.chain.pieperFlange) {
      unityFlangePoseToPieperInput(posChain, quatChain, prep.chain.pieperFlange.toolOffsetUnity, outPos, outQuat);
    } else chainPoseToPieperInput(prep.adapter, posChain, quatChain, outPos, outQuat);
  } else {
    for (let i = 0; i < 3; i++) outPos[i] = posChain[i];
    for (let i = 0; i < 4; i++) outQuat[i] = quatChain[i];
    mirrorPositionGltfUnity(outPos);
    mirrorQuaternionGltfUnity(outQuat);
  }
}

/** Core angles (solver space) -> drive values, in place, no wrapping or clamping. */
export function pieperAnglesOut(prep: PieperPrep, angles: number[]): void {
  if (prep.adapter) pieperAnglesToDrives(prep.adapter, angles, angles);
  // Stored Unity OPW parameters describe the authored base geometry. The
  // The solver returns the physical drive angle (value + Offset).
  // Adapted solves already include Offset in their measured zero pose.
  else for (let i = 0; i < 6; i++) angles[i] -= prep.unityDrives?.[i]?.Offset ?? 0;
}

/**
 * The ONLY robot Pieper entry point. Input is always the base-local chain TCP.
 * R3-2: every slot is checked against the real chain before any caller can select
 * it, for both measured and stored Unity parameters.
 */
export function solvePieperForRobot(robot: RVRobotIK, posChain: Vec3, quatChain: Quat): IKSolution[] | null {
  if (!ikSolverRegistry.available) return null;
  if (pieperToolTcpRefusal(robot)) return [];
  const prep = preparePieperRobot(robot, _pieperPrep);
  if (!prep) return null;
  for (let i = 0; i < 3; i++) if (!Number.isFinite(posChain[i])) return null;
  for (let i = 0; i < 4; i++) if (!Number.isFinite(quatChain[i])) return null;
  pieperPoseIn(prep, posChain, quatChain, _pieperPos, _pieperQuat);
  const solutions = ikSolverRegistry.solvePieper(prep.params, _pieperPos, _pieperQuat);
  if (!solutions) return null;
  for (const solution of solutions) {
    pieperAnglesOut(prep, solution.angles);
    let finite = solution.angles.length === 6;
    for (let i = 0; i < 6; i++) finite = finite && Number.isFinite(solution.angles[i]);
    if (!finite) { solution.reachable = false; continue; }
    const tcp = chainFk(prep.chain, solution.angles, _pieperFk).tcp;
    solution.reachable = solution.reachable
      && positionErrorMm(tcp.pos, posChain) < PIEPER_FK_POSITION_TOLERANCE_MM
      && orientationErrorDeg(tcp.quat, quatChain) < PIEPER_FK_ORIENTATION_TOLERANCE_DEG;
  }
  return solutions;
}

/** Cold derivation check, only when a provider is already loaded. Offline
 * authoring still uses the adapter's deterministic 64-pose forward check.
 * Probe nonsingular joint poses, including within asymmetric authored limits.
 */
export function opwRoundTripFailure(chain: JointChainParams, adapter: OpwAdapter): string | null {
  if (!ikSolverRegistry.available) return null;
  const params = adapter.params;
  const pos: Vec3 = [0, 0, 0], quat: Quat = [0, 0, 0, 1];
  for (const sample of [[17, -28, 43, 19, 51, -23], [-31, 36, -47, 27, -53, 41], [23, 42, 31, -37, 63, 29]]) {
    const joints = sample.map((value, i) => Math.max(chain.jointLimits?.lower[i] ?? -Infinity,
      Math.min(chain.jointLimits?.upper[i] ?? Infinity, value)));
    const target = chainFk(chain, joints).tcp;
    chainPoseToPieperInput(adapter, target.pos, target.quat, pos, quat);
    const solutions = ikSolverRegistry.solvePieper(params, pos, quat);
    const closes = solutions?.some(solution => {
      if (!solution.reachable || solution.angles.length !== 6 || !solution.angles.every(Number.isFinite)) return false;
      const drives = pieperAnglesToDrives(adapter, solution.angles, [0, 0, 0, 0, 0, 0]);
      const actual = chainFk(chain, drives).tcp;
      return positionErrorMm(actual.pos, target.pos) < .01 && orientationErrorDeg(actual.quat, target.quat) < .01;
    });
    if (!closes) return `OPW FK -> IK -> FK failed with loaded solver v${ikSolverRegistry.version} at [${joints.join(', ')}] (required < 0.01 mm / 0.01 deg; solver-dependent rejection)`;
  }
  return null;
}

/** Cold diagnostic probes only. Never infer a broken solver from a singular
 * home pose, or from limits that admit no nonsingular probe. Physical frames
 * avoid depending on the adapter's angle convention (including stored Unity OPW parameters).
 */
export function pieperSelfCheckSamples(chain: JointChainParams): number[][] {
  const samples: number[][] = [];
  const vector = (a: Vec3, b: Vec3) => new Vector3(...a).sub(new Vector3(...b));
  for (let probe = 0; probe < 24 && samples.length < 3; probe++) {
    const joints = Array.from({ length: 6 }, (_, i) => {
      const fraction = .2 + .6 * (((probe + 1) * [37, 61, 43, 59, 67, 41][i] % 101) / 101);
      const lower = chain.jointLimits?.lower[i] ?? -180;
      const upper = chain.jointLimits?.upper[i] ?? 180;
      const lo = Number.isFinite(lower) ? lower : Number.isFinite(upper) ? upper - 360 : -180;
      const hi = Number.isFinite(upper) ? upper : lo + 360;
      return hi >= lo ? lo + (hi - lo) * fraction : NaN;
    });
    if (!joints.every(Number.isFinite)) continue;
    const { frames } = chainFk(chain, joints);
    const axis = (i: number) => new Vector3(...quatRotate(frames[i].quat,
      Array.from(chain.axisDir.subarray(i * 3, i * 3 + 3)) as Vec3));
    // |sin(q5)|: A4/A6 must not align at a wrist singularity.
    if (axis(3).cross(axis(5)).length() < .15) continue;
    const upperArm = vector(frames[2].pos, frames[1].pos);
    const forearm = vector(frames[4].pos, frames[2].pos);
    const scale = upperArm.length() + forearm.length();
    // Shoulder/elbow must not be stretched or folded into a line.
    if (upperArm.length() === 0 || forearm.length() === 0
      || upperArm.clone().cross(forearm).length() < .15 * upperArm.length() * forearm.length()) continue;
    // The wrist centre must stay away from the A1 axis (candle singularity).
    if (!(scale > 0) || vector(frames[4].pos, frames[0].pos).cross(axis(0)).length() < .03 * scale) continue;
    samples.push(joints);
  }
  return samples;
}

/**
 * Express a target's world pose in a base (robot) local frame, in `frame`, and
 * write position + quaternion into the caller's reusable tuples — ready for
 * `solveCobot` / `solvePieper`. No per-call allocation. Shared by the LIN
 * replay, the interactive edit plugin (re-solve) and the path visualizer
 * (reachability check).
 *
 * Two steps, each doing one thing (plan-772 F5):
 *
 * 1. **The pose, scale-free.** The relative translation is taken as it is. A
 *    node's own scale is not part of its pose — Unity's `RobotIK` reads
 *    `target.position` / `target.rotation` and never the scale — and the
 *    translation of `base⁻¹ · target` does not carry the target's scale
 *    anyway, only the base's local units, which is what the chain is in too.
 *    This used to DIVIDE by the decomposed scale, which both rescaled the
 *    position by the target's own scale and, through the sign
 *    `Matrix4.decompose()` puts on `scale.x` for a negative determinant,
 *    silently performed step 2 for mirrored targets only.
 * 2. **The frame, named.** `'unity'` applies the glTF ⇄ Unity mirror
 *    explicitly, to the position AND the quaternion.
 *
 * `_poseScl` is still decomposed because `Matrix4.decompose` needs the
 * out-parameter; nothing reads it any more.
 */
export function targetPoseInBase(
  baseMatrixWorld: Matrix4,
  targetMatrixWorld: Matrix4,
  outPos: [number, number, number],
  outQuat: [number, number, number, number],
  frame: IKSolveFrame,
): void {
  _poseMat.copy(baseMatrixWorld).invert().multiply(targetMatrixWorld);
  _poseMat.decompose(_posePos, _poseQuat, _poseScl);
  outPos[0] = _posePos.x;
  outPos[1] = _posePos.y;
  outPos[2] = _posePos.z;
  outQuat[0] = _poseQuat.x; outQuat[1] = _poseQuat.y; outQuat[2] = _poseQuat.z; outQuat[3] = _poseQuat.w;
  if (frame === 'unity') {
    mirrorPositionGltfUnity(outPos);
    mirrorQuaternionGltfUnity(outQuat);
  }
}

const _serialFk = createChainFkResult();
const _serialHomeFk = createChainFkResult();
const _serialZero = [0, 0, 0, 0, 0, 0, 0];
const _serialAxis = new Vector3(), _serialTargetAxis = new Vector3();
const _serialHomeQuat = new Quaternion(), _serialTargetQuat = new Quaternion();

/** Return the orientation to solve and verify, or null for uncontrollable tilt. */
function serialTargetOrientation(chain: SerialChainParams, quat: Quat): Quat | null {
  const i = chain.axisKind.findIndex(k => k === 0);
  if (i >= 0 && !isScaraChain(chain)) return quat;
  const home = chainFk(chain, _serialZero, _serialHomeFk);
  if (i < 0) {
    // Cartesian drives fix the TCP orientation. Only its local Z approach matters.
    if (_serialTargetQuat.fromArray(quat).lengthSq() < 1e-12) return null;
    _serialAxis.set(0, 0, 1).applyQuaternion(_serialHomeQuat.fromArray(home.tcp.quat));
    _serialTargetAxis.set(0, 0, 1).applyQuaternion(_serialTargetQuat.normalize());
  } else {
    // SCARA can rotate about its common axis, even with a tilted TCP mount.
    _serialAxis.fromArray(chain.axisDir, i * 3).applyQuaternion(_serialHomeQuat.fromArray(home.frames[i].quat));
    _serialTargetQuat.fromArray(quat).multiply(_serialHomeQuat.fromArray(home.tcp.quat).invert());
    _serialTargetAxis.copy(_serialAxis).applyQuaternion(_serialTargetQuat);
  }
  const tilt = _serialAxis.angleTo(_serialTargetAxis) * 180 / Math.PI;
  return tilt <= PIEPER_FK_ORIENTATION_TOLERANCE_DEG ? (i < 0 ? home.tcp.quat : quat) : null;
}

export function chainOrientationControllable(chain: SerialChainParams, quat: Quat): boolean {
  return serialTargetOrientation(chain, quat) !== null;
}

/** Serial-chain provider answers must close against the public FK before selection. */
export function solveChainForRobot(robot: RVRobotIK, pos: Vec3, quat: Quat, opts?: CobotSolveOpts): IKSolution[] | null {
  const chain = robot.getJointChain();
  if (!isSerialChain(chain) || !ikSolverRegistry.canSolveChain || !ikSolverRegistry.wouldGrantLiveSolve(robot.node.uuid)) return null;
  if (!pos.every(Number.isFinite) || !quat.every(Number.isFinite)) return [];
  const targetQuat = serialTargetOrientation(chain, quat);
  if (!targetQuat) return [];
  const solutions = ikSolverRegistry.solveChain(chain, pos, targetQuat, opts);
  if (!solutions) return null;
  for (const solution of solutions) {
    if (solution.angles.length !== chain.axisCount || !solution.angles.every(Number.isFinite)) {
      solution.reachable = false;
      continue;
    }
    const tcp = chainFk(chain, solution.angles, _serialFk).tcp;
    // Base-local units may be millimetres in a scaled placement; measure physical error.
    const errorMm = positionErrorMm(tcp.pos, pos, robot.node.matrixWorld.elements);
    solution.reachable = solution.reachable && errorMm < PIEPER_FK_POSITION_TOLERANCE_MM
      && orientationErrorDeg(tcp.quat, targetQuat) < PIEPER_FK_ORIENTATION_TOLERANCE_DEG;
  }
  return solutions;
}
