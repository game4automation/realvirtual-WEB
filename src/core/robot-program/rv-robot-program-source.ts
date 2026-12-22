// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVIKPath } from '../engine/rv-ik-path';
import type { IkPathToProgramOptions } from './rv-ik-path-to-program';
import type { RobotProgram, RobotProgramRefusal } from './rv-robot-program';

export interface RobotProgramSource {
  id: string;
  build(args: unknown): Promise<RobotProgram>;
}

export interface RobotPathSourceArgs {
  path: RVIKPath | null;
  options?: IkPathToProgramOptions;
}

const sources = new Map<string, RobotProgramSource>();

/** The disposer removes only this registration, never a later replacement. */
export function registerRobotProgramSource(source: RobotProgramSource): () => void {
  sources.set(source.id, source);
  return () => { if (sources.get(source.id) === source) sources.delete(source.id); };
}

export function unregisterRobotProgramSource(id: string): void { sources.delete(id); }
export function getRobotProgramSource(id: string): RobotProgramSource | undefined { return sources.get(id); }

registerRobotProgramSource({
  id: 'path',
  async build(args: unknown) {
    const { ikPathToProgram } = await import('./rv-ik-path-to-program');
    const input = args as RobotPathSourceArgs;
    return ikPathToProgram(input?.path ?? null, input?.options);
  },
});

/** No Private import and no recording implementation: the missing port is named. */
export async function buildRobotProgramSource(id: string, args: unknown): Promise<
  { ok: true; program: RobotProgram } | { ok: false; refusal: RobotProgramRefusal }
> {
  const source = getRobotProgramSource(id);
  if (!source) return { ok: false, refusal: { code: 'unavailable', message: `Robot program source "${id}" is unavailable.` } };
  const program = await source.build(args);
  if (id === 'path' || id === 'recording') program.Source = id;
  return { ok: true, program };
}
