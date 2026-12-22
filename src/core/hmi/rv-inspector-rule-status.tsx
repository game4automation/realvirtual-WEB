// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import { Button, Typography } from '@mui/material';
import { pathBlendSlot } from '../engine/rv-ik-path';
import { uiMetaLoaded, uiMetaLoadError, uiMetaDiagnostics } from '../engine/rv-ui-meta';
import { InspectorActionRow, inspectorActionButtonSx } from './rv-inspector-blocks';
import { FS, WARN } from './shared-sx';

// Reads the slot at render time: it can show stale until the next re-render if the provider registers after the Inspector opened.
export function BlendUnavailableNotice({ component, data }: { component: string; data: Record<string, unknown> }) {
  if (component !== 'IKTarget' || data.EnableBlending !== true || pathBlendSlot.createRun) return null;
  return <InspectorActionRow>
    <Typography role="note" sx={{ fontSize: FS.micro, color: WARN }}>
      Blending is not available in this build: the path halts at every target.
    </Typography>
  </InspectorActionRow>;
}

/** `component` is the section's base component type: a metadata conflict is shown only in the
 *  sections of the component it belongs to, a failed load in every section. */
export function RuleLoadNotice({ retry, component }: { retry: () => Promise<unknown>; component: string }) {
  const [retrying, setRetrying] = useState(false);
  const failed = !!uiMetaLoadError() && !uiMetaLoaded();
  const diagnostics = uiMetaDiagnostics().filter(diagnostic => diagnostic.component === component);
  if (!failed && !diagnostics.length) return null;
  return <InspectorActionRow>
    <Typography role="alert" sx={{ fontSize: FS.micro, color: WARN }}>
      {failed ? 'Field rules could not be loaded. Fields with rules remain unavailable.'
        : diagnostics.map(diagnostic => diagnostic.message).join('; ')}
    </Typography>
    {failed && <Button size="small" disabled={retrying} sx={inspectorActionButtonSx}
      onClick={() => {
        setRetrying(true);
        void retry().catch(() => undefined).finally(() => setRetrying(false));
      }}>{retrying ? 'Loading field rules…' : 'Retry field rules'}</Button>}
  </InspectorActionRow>;
}
