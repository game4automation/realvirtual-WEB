// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useSyncExternalStore } from 'react';
import { ConfirmActionDialog } from './ConfirmActionDialog';
import { closeDeleteConfirm, deleteConfirmSnapshot, subscribeDeleteConfirm } from './delete-confirm-store';

export default function DeleteConfirmHost() {
  const action = useSyncExternalStore(subscribeDeleteConfirm, deleteConfirmSnapshot);
  return <ConfirmActionDialog action={action} onClose={closeDeleteConfirm} />;
}
