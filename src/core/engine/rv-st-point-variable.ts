// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { suggestStIdentifier } from './rv-st-identifier';

/** GVL declarations expose both the qualified spelling and the same unqualified signal. */
export function canonicalMotionTargetVariable(symbol: string): string {
  const trimmed = symbol.trim();
  return trimmed.slice(trimmed.lastIndexOf('.') + 1).toLowerCase();
}

/** A suggestion is a new declared ST symbol, never a node lookup key. */
export function suggestMotionTargetVariable(name: string): string {
  const identifier = name.normalize('NFKD').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return suggestStIdentifier(`P_${identifier || 'Point'}`, 'P_Point');
}
