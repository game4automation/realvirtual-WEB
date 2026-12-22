// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalValue } from '../interfaces/base-industrial-interface';

/**
 * plc-chain-types — the shapes of `plc.chainStatus` (plan-2337).
 *
 * Type-only on purpose: the command is an AI/MCP query, so neither its shapes
 * nor its body may ride in the startup graph (`plc-control.ts` is eager via the
 * DES toolbar; tests/bundle-eager-imports.node.test.ts). Structural duplicates,
 * no private imports (contract-tier-boundary 5). The optional
 * `PlcControl.chainStatus` member is added below by module augmentation, so
 * every `PlcControl` consumer that sees these types also sees the member.
 */

declare module './plc-control' {
  interface PlcControl {
    /**
     * Sequence-chain status of the deployed program (plan-2337 `plc.chainStatus`):
     * per `CASE <stepVar> OF` chain the active step, its dwell time and the
     * transition conditions it waits on, with their current operand values.
     * Optional — absent without the private PLC; the command then answers
     * "unavailable".
     */
    chainStatus?(query?: PlcChainQuery): PlcChainProgramStatus;
  }
}


/** How a chain is read: from the virtual PLC (default) or from an external PLC's coupled signals. */
export interface PlcChainQuery {
  /**
   * Present when an EXTERNAL PLC drives the model. Values then come only from
   * signals coupled to it (gate decision G3) — a local runner value is never
   * reported as an external one.
   */
  readonly external?: {
    /** Current value of a model signal, undefined when unknown. */
    read(signal: string): SignalValue | undefined;
    /** True when the signal is coupled to the external controller. */
    coupled(signal: string): boolean;
  };
}

/** One operand of a transition condition with its current value. */
export interface PlcChainOperand {
  /** The ST expression of the operand (`Start`, `tWait.Q`). */
  name: string;
  value: SignalValue | 'unknown';
  /** Why the value is unknown (e.g. `not-coupled`, `not-observed`). */
  reason?: string;
}

/** One transition out of the active step. */
export interface PlcChainTransition {
  /** The step the transition leads to (a number, or the source spelling of a constant). */
  to: number | string;
  /** The condition as written in the source (conjunction of the enclosing IF branches). */
  condition: string;
  /** 1-based line of the assignment to the step variable. */
  line: number;
  operands: PlcChainOperand[];
}

/** One `CASE <stepVar> OF` chain of a program. */
export interface PlcChainEntry {
  stepVar: string;
  /** The active step, or `unknown` (see {@link stepReason}). */
  step: number | 'unknown';
  stepReason?: string;
  /** Seconds the chain has been in `step`; null when unknown. */
  dwellSec: number | null;
  /** `entry` = since the runner saw the step entered; `observation` = since this observer first saw it. */
  dwellSince: 'entry' | 'observation';
  /** Transitions out of the active step (empty in a step without one). */
  waitingFor: PlcChainTransition[];
  /** 1-based line of the CASE statement. */
  line: number;
}

/** Chain status of one program. */
export interface PlcChainProgramStatus {
  chains: PlcChainEntry[];
  /** False for an external PLC: its program cannot be verified against the twin's source. */
  sourceVerified: boolean;
  /** True when the last requested source differs from the deployed one (a failed redeploy). */
  staleSource: boolean;
  /** Hash of the deployed source, for comparing two answers. */
  sourceHash: string | null;
  /** Chains found in a form v1 does not read (`unsupported-chain-form`), with their line. */
  unsupported: { line: number; reason: string }[];
}
