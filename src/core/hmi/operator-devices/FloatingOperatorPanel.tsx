// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useLayoutEffect, useRef, useState } from 'react';
import { Box } from '@mui/material';
import type { UISlotProps } from '../../rv-ui-plugin';
import type { PanelArea, WebOperatorPanelEntry } from '../../engine/rv-web-operator-panel';
import { INK_LOW } from '../shared-sx';
import { OperatorPanel } from './OperatorPanel';

const DEVICE_WIDTH = 74;

function ScrollGutter({ left }: { left: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const content = ref.current!.parentElement!;
    const stack = content.parentElement!;
    const measure = () => setOverflow(stack.scrollHeight > stack.clientHeight);
    const observer = new ResizeObserver(measure);
    observer.observe(stack);
    observer.observe(content);
    measure();
    return () => observer.disconnect();
  }, []);
  return <Box ref={ref} data-rv-panel-scroll="" hidden={!overflow} sx={{
    position: 'absolute', [left ? 'right' : 'left']: 0, top: 0, bottom: 0, width: 'var(--rv-panel-gutter)',
    pointerEvents: 'auto', touchAction: 'pan-y',
    '&::after': { content: '""', display: 'block', margin: 'auto', width: 4, height: '100%',
      borderRadius: '2px', background: INK_LOW, boxShadow: '0 0 3px #0008' },
  }} />;
}

/** Only devices and the inner scroll gutter intercept viewport input. */
export default function FloatingOperatorPanel({ entries, viewer }: UISlotProps & { entries: readonly WebOperatorPanelEntry[] }) {
  const groups = new Map<PanelArea, WebOperatorPanelEntry[]>();
  for (const entry of entries) {
    if (!entry.floatingArea || !entry.open) continue;
    const group = groups.get(entry.floatingArea) ?? [];
    group.push(entry);
    groups.set(entry.floatingArea, group);
  }
  // One safe rectangle for all four stacks. Middle ends at 66%, bottom
  // starts at 66% + 8px. The inner 20% always belongs to the camera.
  return <Box sx={{
    position: 'absolute', pointerEvents: 'none',
    top: 'max(12px, env(safe-area-inset-top))', bottom: 'max(12px, env(safe-area-inset-bottom))',
    left: 'max(12px, env(safe-area-inset-left))', right: 'max(12px, env(safe-area-inset-right))',
  }}>{[...groups].map(([area, panels]) => {
    const left = area.endsWith('left');
    const side = left ? 'left' : 'right';
    return <Box key={area} data-rv-panel-area={area} style={{ pointerEvents: 'none' }} sx={{
      position: 'absolute', [side]: 0, maxWidth: 0.4, overflowY: 'auto', overflowX: 'hidden',
      overscrollBehavior: 'contain', scrollbarWidth: 'none',
      ...(area.startsWith('middle') ? { top: '50%', transform: 'translateY(-50%)', maxHeight: '32%' }
        : { bottom: 0, maxHeight: 'calc(34% - 8px)' }),
      '--rv-cap-size': '64px',
    }}>
      <Box sx={{
        '--rv-panel-gutter': '30px',
        position: 'relative', display: 'flex', flexDirection: 'column', gap: 1,
        alignItems: left ? 'flex-start' : 'flex-end', [left ? 'paddingRight' : 'paddingLeft']: 'var(--rv-panel-gutter)',
      }}>
        <ScrollGutter left={left} />
        {panels.map(panel => <Box key={panel.panelId} role="group" aria-label={panel.title} sx={{
          flex: 'none', maxWidth: '100%', display: 'flex', flexWrap: 'wrap', gap: 1, justifyContent: left ? 'flex-start' : 'flex-end',
          '& > *': { width: DEVICE_WIDTH, pointerEvents: 'auto', userSelect: 'none', WebkitTouchCallout: 'none' },
          touchAction: 'none',
          WebkitTapHighlightColor: 'transparent',
          '& button': { touchAction: 'none', width: DEVICE_WIDTH },
          // Keep the keyboard ring inside the stack's scroll clip.
          '& button:focus-visible': { outlineOffset: '-2px' },
          '& [data-part=legend]': { width: DEVICE_WIDTH, textShadow: '0 1px 3px #000, 0 0 4px #0008' },
        }}>
          <OperatorPanel floating panelId={panel.panelId} viewer={viewer} source={panel.controller} title={panel.title} />
        </Box>)}
      </Box>
    </Box>;
  })}</Box>;
}
