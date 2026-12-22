// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Box, Button, Typography } from '@mui/material';
import type { CadImportProvider } from '../../core/import/rv-import-provider';
export function isImportSource(provider: CadImportProvider): boolean {
  return (provider.kind ?? (provider.formats !== undefined || provider.importFormats !== undefined ? 'format' : 'source')) === 'source';
}
export function ImportSources({ providers, onSelect, busy }: {
  providers: readonly CadImportProvider[]; onSelect: (id: string) => void; busy: boolean;
}) {
  const sources = providers.filter(isImportSource);
  if (!sources.length) return null;
  return <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5 }}>
    <Typography variant="caption">From:</Typography>
    {sources.map((provider, i) => <Box key={provider.id} sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
      {i > 0 && <Typography variant="caption">·</Typography>}
      <Button size="small" disabled={busy} onClick={() => onSelect(provider.id)}>{provider.label}</Button>
    </Box>)}
  </Box>;
}
