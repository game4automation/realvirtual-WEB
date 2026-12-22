// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../../core/rv-viewer';
import type { RVIKPath } from '../../core/engine/rv-ik-path';
import { parseNodeAddress } from '../../core/engine/rv-node-id';
import { downloadTextFile } from '../../core/hmi/rv-download-text-file';
// Type-only: erased at build time, so it does NOT put the export core into this
// chunk. Every VALUE from `src/core/robot-program/` is reached by `import()`.
import type { RobotProgram } from '../../core/robot-program/rv-robot-program';
import type { RobotPostProcessorOptions } from '../../core/robot-program/rv-robot-vendors';

export interface IkProgramExportArgs extends Pick<RobotPostProcessorOptions,
  'toolId' | 'baseId' | 'emitHomeAtStart' | 'uFrame' | 'uTool' | 'snapToPredefined'
  | 'kinematicNumber' | 'motionSet' | 'realVarBaseIndex' | 'coordinateSystem'> {
  readonly vendor: string; readonly pathPath?: string; readonly axisBased?: boolean;
  readonly includeLinkedPaths?: boolean; readonly download?: boolean;
  readonly interface?: string; readonly source?: string;
  readonly frameMode?: 'feature' | 'baked'; readonly jointSpeedAt100?: number;
  readonly jointAccel?: number; readonly linSpeed?: number; readonly linAccel?: number; readonly blendClamp?: number;
}

/** Capabilities captured from the command's current viewer, without exposing its helpers. */
export interface RobotProgramExportContext {
  getViewer(): RVViewer | undefined;
  tierBlock(): { tier: string; maxLiveSolvingRobots: number; canSolveCobot: boolean; canSolveChain: boolean };
  findPath(path?: string): { path: string; ikPath: RVIKPath; robotPath: string } | { error: string };
  problemsFor(path: string): unknown;
}

/**
 * How many instructions carry freshly solved angles and how many fall back to
 * the ones baked into the file — the one number that says whether an exported
 * program describes the rig as it is today (plan-773 Phase 4's `AnglesSource`).
 *
 * `none` never reaches a successful answer: a vendor refuses on it.
 */
function countAnglesSources(prog: RobotProgram): { solved: number; baked: number; none: number } {
  const out = { solved: 0, baked: 0, none: 0 };
  for (const m of [...prog.Instructions, ...(prog.Subprograms ?? []).flatMap(s => s.Instructions)]) {
    if (m.Kind === undefined || m.Kind === 'Move') out[m.AnglesSource]++;
  }
  return out;
}

/**
 * The export itself — the body of `ik.program.export` (plan-773 F18/F19).
 *
 * Every `src/core/robot-program/` module is reached through `import()` here
 * and nowhere else in this file, which is what keeps the export core (and
 * each vendor formatter) out of the default load (plan-773 §2.5).
 *
 * The order of the three steps is the order of their cost and of their
 * authority: the vendor ID is validated from the STATIC metadata table (no
 * chunk), then the program is built (which runs the licence gate and the F21
 * check and may refuse), and only a program that survived both loads a
 * formatter.
 */
export async function exportRobotProgram(
  context: RobotProgramExportContext,
  vendor: string,
  pathPath?: string,
  axisBased?: boolean,
  includeLinkedPaths?: boolean,
  download?: boolean,
  interfaceId?: string,
  source = 'path',
  vendorOptions: RobotPostProcessorOptions = {},
): Promise<string> {
  const features = context.getViewer()?.features;
  if (features?.statuses?.().some(f => f.id === 'robot-program-export')) {
    await features.ensure('robot-program-export', 'command:ik.program.export');
  }
  const { ROBOT_VENDORS, isRobotVendorId, loadRobotPostProcessor } =
    await import('../../core/robot-program/rv-robot-vendors');
  const vendorList = Object.values(ROBOT_VENDORS)
    .map((v) => ({ id: v.id, displayName: v.displayName, fileExtension: v.fileExtension, description: v.description, options: v.options }));

  if (!isRobotVendorId(vendor)) {
    return JSON.stringify({
      error: `Robot program vendor "${vendor}" is unavailable.`,
      ok: false,
      refusal: { code: 'unavailable', message: `Robot program vendor "${vendor}" is unavailable.` },
      vendors: vendorList,
      ...context.tierBlock(),
    });
  }
  const info = ROBOT_VENDORS[vendor];
  for (const option of info.options ?? []) {
    const value = vendorOptions[option.key];
    if (value === undefined) continue;
    const valid = option.type === 'number'
      ? typeof value === 'number' && Number.isFinite(value)
        && (!option.integer || Number.isSafeInteger(value))
        && (option.min === undefined || value >= option.min) && (option.max === undefined || value <= option.max)
      : option.type === 'boolean' ? typeof value === 'boolean'
        : typeof value === 'string' && (!option.choices || option.choices.some(choice => choice.value === value));
    if (!valid) return JSON.stringify({ ok: false, refusal: { code: 'kinematics',
      message: `Invalid ${info.displayName} option "${option.key}" (${option.label}).` }, vendors: vendorList });
  }

  const { getRobotProgramSource, buildRobotProgramSource } = await import('../../core/robot-program/rv-robot-program-source');
  if (!getRobotProgramSource(source)) {
    return JSON.stringify({ ok: false, refusal: { code: 'unavailable', message: `Robot program source "${source}" is unavailable.` }, vendors: vendorList });
  }

  const found = context.findPath(pathPath);
  if ('error' in found) return JSON.stringify({ error: found.error, vendors: vendorList, ...context.tierBlock() });

  const built = await buildRobotProgramSource(source, { path: found.ikPath, options: { includeLinkedPaths: includeLinkedPaths === true } });
  if (!built.ok) return JSON.stringify({ ok: false, refusal: built.refusal, vendors: vendorList });
  const prog = built.program;

  const head = {
    ...context.tierBlock(),
    vendorId: info.id,
    vendor: info.displayName,
    source,
    ...(interfaceId === undefined ? {} : { interface: interfaceId }),
    axisBased: axisBased !== false,
    path: found.path,
    robot: found.robotPath,
    program: prog.Name,
    waypoints: [...prog.Instructions, ...(prog.Subprograms ?? []).flatMap(s => s.Instructions)]
      .filter(m => m.Kind === undefined || m.Kind === 'Move').length,
    fkCheck: prog.FkCheck,
    problems: context.problemsFor(found.path),
  };

  // A refusal from the licence gate (E3) or the F21 check: answer it without
  // loading a formatter — there is nothing for one to format.
  if (prog.refusal) {
    return JSON.stringify({ ok: false, ...head, refusal: prog.refusal, warnings: prog.Warnings });
  }

  // Inspect the built program, including linked paths and subprograms. A motion-only
  // export needs no CONNECT mapping, selection or configuration warnings (Option A).
  const usesSignals = [...prog.Instructions, ...(prog.Subprograms ?? []).flatMap(s => s.Instructions)].some(m =>
    m.Kind === undefined || m.Kind === 'Move'
      ? !!(m.SetSignalName || m.WaitSignalName || m.PickPlaceSignalName)
      : m.Kind === 'SetOutput' || m.Kind === 'WaitInput');
  let ioMap: RobotPostProcessorOptions['ioMap'];
  if (usesSignals) {
    const { createRobotIoMap } = await import('../../core/robot-program/rv-robot-io-map');
    const { getConnectSnapshot, hasLoadedConnectInterfaces } = await import('../../core/hmi/connect-state');
    const { currentDocumentIdentity } = await import('../../core/hmi/connect-file-sync');
    const snapshot = getConnectSnapshot();
    const loaded = hasLoadedConnectInterfaces();
    const hasConfigFile = currentDocumentIdentity().ref !== null;
    const io = createRobotIoMap({
      interfaces: snapshot.interfaces,
      configuration: snapshot.gatewayUnreachable ? 'unreachable' : loaded || snapshot.interfaces.length ? 'available'
        : snapshot.state === 'disconnected' && !hasConfigFile && !snapshot.activeProfile ? 'absent' : 'unreachable',
      interface: interfaceId,
      signalNameForAddress: address => {
        const viewer = context.getViewer();
        if (!viewer?.registry || !viewer.signalStore) return undefined;
        const { nodeId, occurrence } = parseNodeAddress(address);
        const node = viewer.registry.getNodeByAddress(nodeId, occurrence);
        if (!node) return undefined;
        const path = viewer.registry.getPathForNode(node);
        return path ? viewer.signalStore.exactNameForPath(path) : undefined;
      },
    });
    if (!io.ok) return JSON.stringify({ ok: false, ...head, refusal: io.refusal, warnings: prog.Warnings });
    ioMap = io.map;
  }

  const pp = await loadRobotPostProcessor(vendor, { ...vendorOptions, robot: found.ikPath.robot,
    axisBased: axisBased !== false, ioMap });
  const result = pp.emit(prog);
  if (!result.ok) {
    return JSON.stringify({ ok: false, ...head, refusal: result.refusal, warnings: result.warnings });
  }

  let downloaded = false;
  if (download === true) {
    for (const f of result.files) downloadTextFile(f.content, f.fileName);
    downloaded = typeof document !== 'undefined';
  }

  return JSON.stringify({
    ok: true,
    ...head,
    files: result.files,
    anglesSources: countAnglesSources(prog),
    warnings: result.warnings,
    disclaimer: result.disclaimer,
    downloaded,
  });
}
