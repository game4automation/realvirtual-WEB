// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Box } from '@mui/material';
import { ACCENT, DIVIDER, ERROR, INK_HIGH, INK_LOW, INK_MID, WARN } from '../../core/hmi/shared-sx';
import { formatSimLoadTipValues, type SimLoadTipValues } from './sim-load-format';

const BAR_COLORS = { neutral: ACCENT, ok: ACCENT, warn: WARN, critical: ERROR };

/** Plain, readable tooltip content; MUI supplies the shared tooltip surface and timing. */
export function SimLoadTooltipContent(values: SimLoadTipValues) {
  const text = formatSimLoadTipValues(values);
  const bar = (label: string, fraction: number, value: string, budget?: string) => (
    <>
      <Box>{label}</Box>
      <Box>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 1 }}>
          <Box role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100}
            aria-valuenow={Math.round(fraction * 100)} data-severity={values.severity}
            sx={{ width: 64, height: 4, borderRadius: 1, bgcolor: DIVIDER, overflow: 'hidden' }}>
            <Box sx={{ width: `${fraction * 100}%`, height: '100%', borderRadius: 'inherit', bgcolor: BAR_COLORS[values.severity] }} />
          </Box>
          <Box component="span" sx={{ minWidth: '5ch' }}>{value}</Box>
        </Box>
        {budget && <Box sx={{ color: INK_LOW }}>{budget}</Box>}
      </Box>
    </>
  );
  return (
    <Box sx={{ color: INK_HIGH, fontSize: 11 }}>
      <Box sx={{ fontSize: 12, fontWeight: 600 }}>Simulation performance</Box>
      {text.warning && <Box sx={{ mt: 0.5, color: values.renderBound ? WARN : BAR_COLORS[values.severity] }}>{text.warning}</Box>}
      <Box sx={{
        display: 'grid', gridTemplateColumns: 'auto minmax(172px, 1fr)',
        columnGap: 1.5, rowGap: 0.5, mt: 0.75, alignItems: 'center',
        '& > :nth-of-type(odd)': { color: INK_MID },
        '& > :nth-of-type(even)': { textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
      }}>
        {bar('Real-time factor', text.paceFraction, text.realtimeFactor)}
        {bar('Tick load', text.tickLoadFraction, text.tickLoad, text.stepBudget)}
        <Box>Loop pace</Box><Box>{text.loopPace}</Box>
        {values.renderTime && <><Box>Main pass (p95)</Box><Box>{values.renderTime}</Box></>}
        <Box>Lost time</Box><Box>{text.lostTime}</Box>
        <Box>Simulated vs wall</Box><Box>{text.simulatedVsWall}</Box>
      </Box>
      {values.adaptiveQuality && <Box sx={{ mt: 0.5 }}>{values.adaptiveQuality}</Box>}
    </Box>
  );
}
