// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync, statSync } from 'node:fs';
import { resolveAudience } from './rv-audience.mjs';
import { releasedGateIds } from './rv-release-gates.mjs';

// The generator replaces this with null before rewriting sibling names for Pro.
const CHECKOUT = '../../../realvirtual-WebViewer-Private~/src/';

export function publishAudience() {
  let fixed = 'customer';
  if (CHECKOUT && statSync(new URL(CHECKOUT, import.meta.url), { throwIfNoEntry: false })?.isDirectory()) fixed = 'dev';
  return resolveAudience({ fixed });
}

export function publishGateOpen(id) {
  try {
    const audience = publishAudience();
    if (audience !== 'dev') return false;
    const data = JSON.parse(readFileSync(new URL('../../release-gates.json', import.meta.url), 'utf8'));
    return releasedGateIds(data, audience).includes(id);
  } catch {
    return false;
  }
}

export function requirePublishGate(id) {
  if (!publishGateOpen(id)) throw new Error('This operation is unavailable in this workspace. Contact realvirtual for assistance.');
}
