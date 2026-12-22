// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ComponentProps } from 'react';
import { FloatingPanel } from '../FloatingPanel';
import { BridgeSection } from './BridgeSection';
const BRIDGES_WINDOW = { panelId: 'connect-bridges' } as const;
export function BridgesWindow({ open, onClose, ...props }: ComponentProps<typeof BridgeSection> & { open: boolean; onClose: () => void }) {
  return <FloatingPanel open={open} onClose={onClose} title="Bridges" panelId="connect-bridges"
    registeredWindow={BRIDGES_WINDOW} defaultWidth={640} defaultHeight={360}>
    <BridgeSection {...props} />
  </FloatingPanel>;
}
