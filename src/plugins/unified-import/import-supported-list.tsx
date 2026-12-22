// SPDX-License-Identifier: AGPL-3.0-only
import { Typography } from '@mui/material';
import { listImportFormats } from '../../core/import/rv-import-format-list';

export function ImportSupportedList() {
  const formats = listImportFormats();
  if (!formats.length) return null;
  return <Typography variant="caption" color="text.secondary" component="p">
    Supported: {formats.flatMap((f, index) => [
      index > 0 ? ', ' : '',
      <span key={f.id} title={`${f.extensions.map(e => `.${e}`).join(', ')} · ${f.stage}${f.hint ? ` · ${f.hint}` : ''}`}>{f.label}</span>,
    ])}
  </Typography>;
}
