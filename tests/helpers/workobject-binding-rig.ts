// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { WORKOBJECT_INPUTS } from '../../src/core/engine/rv-ik-path-workobject';
import { workobjectRig, type WorkObjectRig } from './workobject-rig';

export function workobjectBindingRig(): WorkObjectRig {
  const h = workobjectRig({ direct: true });
  // workobjectRig registers PLCOutputFloat/Bool inputs and PLCInputBool feedback.
  // Connected providers select the production role derivation for mapped slots.
  for (const field of [...WORKOBJECT_INPUTS, 'InSync', 'TrackFault'] as const) {
    h.store.registerSignalProvider({ interfaceId: 'plc', signal: `${h.prefix}/${field}` }, true);
  }
  return h;
}
