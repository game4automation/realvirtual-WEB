// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// Panel lifecycle notes: doc-ui-visibility.md (Panel ownership and restricted views).

import type { UIVisibilityRule } from './ui-context-store';
import { getViewLockPolicy } from '../rv-view-lock-policy';

/** One panel's gate and the left-panel slot it occupies. */
export interface LeftPanelGate {
  /** `useUIVisible` id — stable, so `ui.visibilityOverrides` can redefine it. */
  readonly id: string;
  /** Code-declared default rule (a deployment override wins over it). */
  readonly rule: UIVisibilityRule;
  /** The `leftPanelManager` panel id this gate's panel renders into. */
  readonly slot: string;
}

export const HIERARCHY_BROWSER_GATE: LeftPanelGate = {
  id: 'hierarchy-browser', rule: { hiddenIn: ['mode:viewer'] }, slot: 'hierarchy',
};

export const PROPERTY_INSPECTOR_GATE = { id: 'property-inspector', rule: { hiddenIn: ['mode:viewer'] } };
export const SIGNAL_LIST_GATE = { id: 'signal-list', rule: {} } as const;
export const PROBLEMS_PANEL_GATE = { id: 'problems-panel', rule: {} } as const;

export const ANNOTATION_PANEL_GATE: LeftPanelGate = {
  id: 'annotation-panel', rule: { hiddenIn: ['mode:viewer'] }, slot: 'annotations',
};

export const CONNECT_PANEL_GATE: LeftPanelGate = {
  id: 'connect-panel', rule: { hiddenIn: ['mode:viewer'] }, slot: 'connect',
};

export const ORDER_PANEL_GATE: LeftPanelGate = {
  id: 'order-panel', rule: { hiddenIn: ['mode:viewer'] }, slot: 'order-manager',
};

export const MACHINE_CONTROL_PANEL_GATE: LeftPanelGate = {
  id: 'machine-control-panel', rule: { hiddenIn: ['mode:viewer'] }, slot: 'machine-control',
};

/** Every gated left panel, in one list — what TopBar reconciles against. */
export const LEFT_PANEL_GATES: readonly LeftPanelGate[] = [
  HIERARCHY_BROWSER_GATE,
  ANNOTATION_PANEL_GATE,
  CONNECT_PANEL_GATE,
  ORDER_PANEL_GATE,
  MACHINE_CONTROL_PANEL_GATE,
];

/**
 * The slots whose panel cannot render right now, given each gate's evaluated
 * visibility (as returned by `useUIVisible`, so deployment overrides are already
 * applied by the caller).
 *
 * Fails OPEN: a gate missing from `visibleById` is treated as visible, so a host
 * that evaluates only some of them never closes a slot it knows nothing about.
 */
export function hiddenLeftPanelSlots(
  visibleById: Readonly<Record<string, boolean>>,
): Set<string> {
  return new Set(
    LEFT_PANEL_GATES.filter((g) => visibleById[g.id] === false || getViewLockPolicy().panels?.[g.id] === false).map((g) => g.slot),
  );
}
