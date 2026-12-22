// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Typography } from '@mui/material';
import { ERROR, FS } from '../../core/hmi/shared-sx';

/** Same inline error treatment as a refused inspector field edit. */
export default function SignalBindingRefusal({ reason }: { reason: string }) {
  return <Typography role="alert" sx={{ px: 1, fontSize: FS.micro, color: ERROR, overflowWrap: 'anywhere' }}>
    {reason.startsWith('placement-mapping-variant') ? 'Shared by all variants. Edit signal bindings in Base configuration.' : reason}
  </Typography>;
}
