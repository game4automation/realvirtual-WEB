// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-robot-vendors.ts — the vendor catalogue and THE lazy boundary of the
 * robot program export (plan-773 Phase 5, F17 / §2.5).
 *
 * ## What "lazy" means here, and what it does not
 *
 * The house rule since 2026-10-23 is that the FEATURE CODE is lazy, not merely
 * a binary blob, and that the proof is the BUILD IMPORT GRAPH rather than a
 * network log — a request that never happens proves nothing about what is
 * already sitting in the entry chunk. Two levels therefore:
 *
 * 1. **Nothing static imports `src/core/robot-program/**`.** Both callers (the
 *    `ik.program.export` command behind `web_robot_program_export`, and the
 *    IKPath inspector's download button) reach the export through `import()`.
 * 2. **Each vendor is its own chunk.** {@link ROBOT_VENDORS} holds one
 *    `import()` per vendor, so an ABB export never downloads the SEW formatter.
 *    That per-vendor split is the concrete thing plan-773 §2.3 bought by
 *    choosing a TypeScript port over a shared WASM core, which loads whole or
 *    not at all.
 *
 * Guarded by `tests/robot-export-lazy.node.test.ts`, which walks the static
 * graph from `src/main.ts` the same way `tests/bundle-eager-imports.node.test.ts`
 * does.
 *
 * ## Why the metadata is duplicated out of the vendor classes
 *
 * {@link RobotVendorInfo} repeats each vendor's display name and extension so a
 * caller can LIST the vendors, validate an id and word a refusal without
 * loading a single formatter — which is the whole point of the boundary. The
 * duplication is a real drift risk, so it is asserted: the lazy test loads every
 * vendor and compares both strings against this table.
 */

import type { RobotPostProcessor } from './rv-robot-postprocessor';
import type { RobotIoMap } from './rv-robot-io-map';
import type { RVRobotIK } from '../engine/rv-robot-ik';

/** The vendor ids this phase ships (plan-773 E2 order: ABB, then SEW). */
export const ROBOT_VENDOR_IDS = ['abb-rapid', 'sew-srlprg'] as const;

/** One of {@link ROBOT_VENDOR_IDS}. */
export type RobotVendorId = string;

/** What a caller can know about a vendor WITHOUT loading its chunk. */
export interface RobotVendorInfo {
  id: RobotVendorId;
  /** Must equal the loaded class's `displayName` (asserted). */
  displayName: string;
  /** Must equal the loaded class's `fileExtension` (asserted). */
  fileExtension: string;
  /** One line for a tool answer / a dropdown. */
  description: string;
  /** Presentation metadata only; options do not load the vendor formatter. */
  options?: readonly RobotVendorOption[];
}

/** Shared option vocabulary for command arguments and registry-driven controls. */
export type RobotVendorOption = {
  key: keyof RobotPostProcessorOptions; label: string;
} & (
  | { type: 'number'; default: number; min?: number; max?: number; step?: number; integer?: boolean }
  | { type: 'boolean'; default: boolean }
  | { type: 'string'; default: string; choices?: readonly { value: string; label: string }[] }
);

/** Vendor metadata, id → info. Static: no vendor chunk is touched by reading it. */
const vendorMetadata: Record<RobotVendorId, RobotVendorInfo> = {
  'abb-rapid': {
    id: 'abb-rapid',
    displayName: 'ABB RAPID',
    fileExtension: '.mod',
    options: [{ key: 'snapToPredefined', label: 'Snap linear speed to predefined ABB speed', type: 'boolean', default: true }],
    description: 'ABB RAPID module (MODULE / PROC main). Axis-based uses MoveAbsJ + jointtarget and is '
      + 'robconf-free; Cartesian uses MoveJ/MoveL + robtarget. A checked TCP matching the targets replaces '
      + 'tool0 with rv_tool. Verify load and work objects on the controller.',
  },
  'sew-srlprg': {
    id: 'sew-srlprg',
    displayName: 'SEW MOVI-C (.srlprg)',
    fileExtension: '.srlprg',
    options: [
      { key: 'kinematicNumber', label: 'Kinematic number', type: 'number', default: 1, min: 1, integer: true },
      { key: 'motionSet', label: 'Motion set', type: 'number', default: 1, min: 1, integer: true },
      { key: 'realVarBaseIndex', label: 'First REALVAR slot', type: 'number', default: 10, min: 0, integer: true },
      { key: 'coordinateSystem', label: 'Coordinate system', type: 'string', default: 'Base' },
    ],
    description: 'SEW MOVI-C / MOVIKIT Robotics sequence program. PTP_J for joint moves, LIN for Cartesian. '
      + 'There is no public language reference — the emitted text form is observed, so KINEMATIC id, '
      + 'MotionSet and the REALVAR mapping must be verified in MOVISUITE.',
  },
};
export const ROBOT_VENDORS: Readonly<Record<RobotVendorId, RobotVendorInfo>> = vendorMetadata;

// The historical Phase-5 ids stay the built-in list; private extensions exist
// only while registered. No public module imports a private implementation.
const vendorLoaders = new Map<string, (options: RobotPostProcessorOptions) => Promise<RobotPostProcessor>>();
const vendorListeners = new Set<() => void>();
export function subscribeRobotVendors(listener: () => void): () => void {
  vendorListeners.add(listener);
  return () => { vendorListeners.delete(listener); };
}
export function registerRobotVendor(info: RobotVendorInfo,
  load: (options: RobotPostProcessorOptions) => Promise<RobotPostProcessor>): () => void {
  if (ROBOT_VENDORS[info.id]) throw new Error(`Robot vendor already registered: ${info.id}`);
  vendorMetadata[info.id] = Object.freeze({ ...info });
  vendorLoaders.set(info.id, load);
  vendorListeners.forEach(listener => listener());
  return () => {
    if (vendorLoaders.get(info.id) !== load) return;
    vendorLoaders.delete(info.id);
    delete vendorMetadata[info.id];
    vendorListeners.forEach(listener => listener());
  };
}

/** Narrowing guard for a wire value. */
export function isRobotVendorId(v: unknown): v is RobotVendorId {
  return typeof v === 'string' && Object.hasOwn(ROBOT_VENDORS, v);
}

/** Options every vendor understands, plus the vendor-specific extras. */
export interface RobotPostProcessorOptions {
  /** Runtime-only robot for a vendor's derived controller-frame adapter. */
  robot?: RVRobotIK | null;
  frameMode?: 'feature' | 'baked';
  /** Leading joint speed at 100%, degrees/s (1..360), default 180. */
  jointSpeedAt100?: number;
  /** Joint acceleration rad/s², default 1.4. */
  jointAccel?: number;
  /** Linear defaults in m/s and m/s². */
  linSpeed?: number;
  linAccel?: number;
  /** Fraction of the shorter neighbouring distance, 0..0.5. */
  blendClamp?: number;
  ioMap?: RobotIoMap;
  /** true (default) => joint moves; false => Cartesian. plan-773 E9. */
  axisBased?: boolean;
  /** KUKA: TOOL_DATA / BASE_DATA ids and optional initial HOME move. */
  toolId?: number;
  baseId?: number;
  emitHomeAtStart?: boolean;
  /** FANUC: default user frame and tool numbers. */
  uFrame?: number;
  uTool?: number;
  /** ABB: snap the linear speed to a predefined `v####`. Default true. */
  snapToPredefined?: boolean;
  /** SEW: `// KINEMATIC:` header id. Default 1. */
  kinematicNumber?: number;
  /** SEW: `MotionSet := <n>`. Default 1. */
  motionSet?: number;
  /** SEW: first `REALVAR[]` slot. Default 10. */
  realVarBaseIndex?: number;
  /** SEW: `// CoordinateSystem := <x>`. Default `Base`. */
  coordinateSystem?: string;
  /** SEW: generation timestamp. Default now — set it to make output stable. */
  generatedAt?: Date;
  /** SEW: program UUID. Default random — set it to make output stable. */
  uuid?: string;
}

/**
 * Load ONE vendor's chunk and construct its postprocessor.
 *
 * The `import()` specifiers are written out literally, one per branch, on
 * purpose: a computed specifier (`./vendors/${id}`) makes Rollup emit a glob of
 * every matching file into a single chunk, which would silently undo the
 * per-vendor split this module exists for.
 */
export async function loadRobotPostProcessor(
  id: RobotVendorId,
  options: RobotPostProcessorOptions = {},
): Promise<RobotPostProcessor> {
  let pp: RobotPostProcessor;
  switch (id) {
    case 'abb-rapid': {
      const { ABBRapidPostProcessor } = await import('./vendors/rv-abb-rapid');
      pp = new ABBRapidPostProcessor({ snapToPredefined: options.snapToPredefined });
      break;
    }
    case 'sew-srlprg': {
      const { SewSrlPrgPostProcessor } = await import('./vendors/rv-sew-srlprg');
      pp = new SewSrlPrgPostProcessor({
        kinematicNumber: options.kinematicNumber,
        motionSet: options.motionSet,
        realVarBaseIndex: options.realVarBaseIndex,
        coordinateSystem: options.coordinateSystem,
        generatedAt: options.generatedAt,
        uuid: options.uuid,
      });
      break;
    }
    default: {
      // Exhaustive by construction; the throw is for a wire value that slipped
      // past `isRobotVendorId`.
      const load = vendorLoaders.get(id);
      if (!load) throw new Error(`Robot program vendor unavailable: ${id}`);
      pp = await load(options);
      break;
    }
  }
  if (options.axisBased !== undefined) pp.axisBased = options.axisBased;
  pp.ioMap = options.ioMap;
  return pp;
}
