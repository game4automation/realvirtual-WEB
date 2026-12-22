// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { BakedAsset } from './rv-bake-chunk';
import type { CommandContext } from '../hmi/rv-command-registry';
import type { EditTarget } from '../hmi/rv-edit-target';
import type { ProblemInput } from '../hmi/problems-store';

export interface SwapContent {
  reference: Readonly<Record<string, unknown>> | null;
  template: Object3D | null;
}

export interface SwapContext {
  command: CommandContext;
  target: EditTarget;
  socket: Object3D;
  socketAddress: string;
  old: SwapContent;
  next: SwapContent & { baked: BakedAsset };
  /** Resolved command report and diagnostics, published only after commit. */
  result?: Record<string, unknown>;
  problems?: ProblemInput[];
  clearProblems?: string[];
}

/** Rebinders write through the captured target; their ops join the swap's history. */
export interface SwapRebinder {
  preflight(old: SwapContent, next: SwapContent, context: SwapContext): void | string | Promise<void | string>;
  prepare(context: SwapContext): void | Promise<void>;
  apply(context: SwapContext): void | Promise<void>;
}

const rebinders = new Map<string, SwapRebinder>();

export function registerSwapRebinder(componentType: string, rebinder: SwapRebinder): () => void {
  if (rebinders.has(componentType)) throw new Error(`Swap rebinder already registered: ${componentType}`);
  rebinders.set(componentType, rebinder);
  return () => { if (rebinders.get(componentType) === rebinder) rebinders.delete(componentType); };
}

/** Snapshot registrations before preflight so activation cannot split the lifecycle. */
export function swapRebinders(): readonly SwapRebinder[] { return [...rebinders.values()]; }
