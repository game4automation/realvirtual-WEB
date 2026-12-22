// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useMemo, useState } from 'react';
import { Box, Button, Typography } from '@mui/material';
import { DetailsDisclosure, InspectorActionRow, inspectorActionButtonSx } from './rv-inspector-blocks';
import { ACCENT, FIELD_BG, FS, INK_LOW, MONO } from './shared-sx';

// Presentation limits only: the stored source and clipboard payload stay intact.
// The generator has result/heap limits, but no source-code size constant.
const MAX_VIEW_BYTES = 200 * 1024;
const MAX_VIEW_LINES = 1000;
const LARGE_CODE_PREVIEW_CHARS = 8192;
const LARGE_CODE_PREVIEW_LINES = 200;

function describeCode(code: string) {
  let lineCount = 1;
  const breaks = /\r\n|\r|\n/g;
  while (breaks.exec(code)) lineCount++;
  const large = code.length > MAX_VIEW_BYTES || new TextEncoder().encode(code).byteLength > MAX_VIEW_BYTES;
  const prefix = large ? code.slice(0, LARGE_CODE_PREVIEW_CHARS) : code;
  const lines = prefix.split(/\r\n|\r|\n/).slice(0, large ? LARGE_CODE_PREVIEW_LINES : MAX_VIEW_LINES);
  return { lineCount, text: lines.join('\n'), numbers: lines.map((_, i) => i + 1).join('\n'),
    truncated: large || lines.length < lineCount };
}

/** Read-only rule source, reached only through the lazy parametric Inspector editor. */
export function ParametricCodeView({ code }: { code?: string }) {
  const description = useMemo(() => code ? describeCode(code) : null, [code]);
  if (!code || !description) return null;
  return <Box sx={{ minWidth: 0, maxWidth: '100%' }}>
    <DetailsDisclosure title="Rule code" summary={<Box component="span" sx={{ display: 'block', whiteSpace: 'normal' }}>
      {description.lineCount} {description.lineCount === 1 ? 'line' : 'lines'} · read-only
    </Box>}>
      <CodeContent key={code} code={code} description={description} />
    </DetailsDisclosure>
  </Box>;
}

function CodeContent({ code, description }: { code: string; description: ReturnType<typeof describeCode> }) {
  const [message, setMessage] = useState('');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setMessage('Code copied.');
    } catch {
      setMessage('Could not copy code. Clipboard access is unavailable.');
    }
  };
  return <>
    <InspectorActionRow>
      <Button size="small" sx={inspectorActionButtonSx} onClick={() => { void copy(); }}>Copy</Button>
    </InspectorActionRow>
    <Typography role="status" sx={{ px: 1, fontSize: FS.label }}>{message}</Typography>
    {description.truncated && <Typography sx={{ px: 1, fontSize: FS.label }}>truncated in view (full code stored)</Typography>}
    <Box component="pre" role="region" aria-label="Family rule code (read-only)" tabIndex={0}
      sx={{ display: 'flex', gap: 1, m: 0, p: 1, minWidth: 0, maxWidth: '100%', maxHeight: 320,
        overflow: 'auto', whiteSpace: 'pre', fontFamily: MONO, fontSize: FS.body, bgcolor: FIELD_BG,
        '&:focus-visible': { outline: `1px solid ${ACCENT}`, outlineOffset: -1 } }}>
      <Box component="span" aria-hidden="true" sx={{ color: INK_LOW, userSelect: 'none', textAlign: 'right', flexShrink: 0 }}>{description.numbers}</Box>
      <code>{description.text}</code>
    </Box>
  </>;
}
