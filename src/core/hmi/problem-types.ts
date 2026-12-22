// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Shared, runtime-free problem entry and reporter input contracts. */
import type { RetargetGroup } from '../engine/rv-retarget-inventory';

export type ProblemSeverity = 'error' | 'warning' | 'info';

/** One actionable statement about the open document. */
export interface ProblemEntry {
  /** Stable across reloads — re-reporting the same problem replaces it. */
  id: string;
  severity: ProblemSeverity;
  /** Machine-readable kind, for grouping and for tests. */
  code: 'missing-reference' | 'duplicate-asset-id' | string;
  /** One line, the headline. */
  title: string;
  /** What was looked for / what the user can act on. Never empty (F16). */
  detail: string;
  /** Node path of the offending node, when there is one. */
  nodePath?: string;
  /** Component owning this diagnostic, including diagnostics without a node. */
  componentType?: string;
  /**
   * The ONE repair this problem offers, as a command (plan-589 §2.7).
   *
   * A command id and its arguments rather than a callback: the store is React-free and serialisable,
   * the rule lives in the command (so the MCP tool and a button are the same verb, plan-499), and a
   * problem re-reported by a later run cannot leave a stale closure behind. `ProblemsPanel` renders
   * it as a button and dispatches it; no entry is obliged to carry one.
   */
  action?: { label: string; commandId: string; args: unknown; showPreview?: boolean };
  /**
   * Not news (plan-628 8.11g): the panel does not open by itself for this entry;
   * it is listed and counted as usual. For live findings whose marker already
   * sits in the 3D view (path-network info / warning).
   */
  quiet?: boolean;
  /** When it was reported (ms epoch), so the panel can order stably. */
  at: number;
  documentKey?: string;
  retarget?: RetargetGroup;
}

/** What a caller hands in; `at` is stamped here so two callers cannot disagree. */
export type ProblemInput = Omit<ProblemEntry, 'at'> & { at?: number };

/** Identity of one robot (or one IK path) in the Problems panel. */
export interface RobotIkProblemSubject {
  /** Node path of the reporting node — the id component, and what the user searches for. */
  nodePath: string;
  /** Node name shown in the title. */
  label: string;
}

