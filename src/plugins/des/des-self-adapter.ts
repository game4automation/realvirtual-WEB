// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { MaterialFlowAdapter } from './material-flow-adapter';

const ADAPTER = Symbol('des.adapter');
const WARNED = Symbol('des.unbound');
type BoundSelf = { [ADAPTER]?: MaterialFlowAdapter; [WARNED]?: boolean };

/** The binding owns this back-reference. A stale self must never find a replacement runner. */
export function bindSelfAdapter(self: object, adapter: MaterialFlowAdapter): void {
  Object.defineProperty(self, ADAPTER, { value: adapter, configurable: true, enumerable: false });
}

export function unbindSelfAdapter(self: object): void {
  delete (self as BoundSelf)[ADAPTER];
}

export function adapterOfSelf(self: object): MaterialFlowAdapter | null {
  const bound = self as BoundSelf;
  if (bound[ADAPTER]) return bound[ADAPTER];
  if (!bound[WARNED]) {
    Object.defineProperty(bound, WARNED, { value: true, enumerable: false });
    console.warn('DES: no scene adapter bound to this material-flow instance');
  }
  return null;
}
