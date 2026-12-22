// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Keep the full validator behind the panel/editor import boundary (tier-boundary 7).
import { parseWebOperatorPanelConfig } from './rv-extras-validator';
import { validateOperatorPanelConfig } from '../hmi/operator-devices/operator-panel-model';

/**
 * Field rule of a `WebOperatorPanel` (plan-543 F1, spec §7d.14): `Config` must
 * parse and be a valid operator panel; with `hasSignal`, every signal it uses
 * must exist in the model. Returns the problems, each with its JSON path
 * (`buttons[3].signal 'BT9' not found in model`) — empty when valid. Active in
 * every build: a panel that silently shows nothing is the failure an author
 * cannot see.
 */
export function webOperatorPanelRuleWarnings(config: unknown, hasSignal?: (name: string) => boolean): string[] {
  const parsed = parseWebOperatorPanelConfig(config);
  if (parsed.errors.length > 0) return parsed.errors;
  return validateOperatorPanelConfig(parsed.raw, hasSignal).errors;
}

