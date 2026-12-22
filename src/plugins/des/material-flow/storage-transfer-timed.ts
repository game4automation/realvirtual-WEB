// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { MaterialFlowSelf } from '../../../core/material-flow/material-flow-self';
import { installTimedTransferFactory, type SpawnInitial } from '../../../core/storage-locations/transfer/storage-transfer-timed-runtime';
import { timedTransferController } from '../../../core/storage-locations/transfer/storage-transfer-timed';
import type { DESRunner } from '../des-runner';
import type { MaterialFlowAdapter } from '../material-flow-adapter';
import type { DESMU } from '../rv-des-mu';

const initializers = new WeakMap<MaterialFlowSelf<any>, SpawnInitial>();
installTimedTransferFactory((self, context) => {
  const spawn = initializers.get(self);
  if (!spawn) throw new Error('StorageTransferTimedBindingRequired');
  return timedTransferController(self, context, spawn);
});

/** DES-internal flow: the selected Source's template and the canonical accept path. */
export function bindTimedTransfer(self: MaterialFlowSelf<any>, runner: DESRunner, adapter: MaterialFlowAdapter): void {
  initializers.set(self, source => {
    const instance = runner.liveInstances.find(i => i.self.root === source && i.def.type === 'Source');
    if (!instance) throw new Error('StorageTransferFillSourceNotBound');
    const mu = instance.self.spawn() as unknown as DESMU;
    if (!adapter.acceptMU(mu)) {
      runner.getManager().retireMU(mu);
      throw new Error('StorageTransferInitialFillRefused');
    }
  });
}
