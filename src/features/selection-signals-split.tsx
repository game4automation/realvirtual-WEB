// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Box } from '@mui/material';
import { HierarchyRowActions } from '../core/hmi/HierarchySectionsHost';
import { ACCENT, FIELD_BORDER_HOVER, INK_MID } from '../core/hmi/shared-sx';
import { usePointerRowHeight } from '../hooks/use-pointer-row-height';
import { signalsHeight } from './selection-signals-preferences';

const TREE_MIN = 120;

export function SignalsSplit({ header, children, count }: {
  header: ReactNode; children: ReactNode; count: number;
}) {
  const panel = useContext(HierarchyRowActions)?.panelRef;
  const section = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLDivElement>(null);
  const row = usePointerRowHeight();
  const saved = signalsHeight.useValue();
  const [preview, setPreview] = useState<number | null>(null);
  const [space, setSpace] = useState({ total: 0, header: 0 });
  const drag = useRef<{ id: number; start: number; next: number; frame?: number } | null>(null);

  useLayoutEffect(() => {
    const tree = panel?.current?.querySelector<HTMLElement>('[role="tree"]');
    const body = section.current!;
    const head = title.current!;
    if (!tree) return;
    // The two flex items share the space left after filters and panel chrome.
    // TanStack observes each scroll element itself when the split changes.
    const measure = () => {
      const total = Math.round(tree.getBoundingClientRect().height + body.getBoundingClientRect().height);
      const header = head.offsetHeight;
      setSpace(old => old.total === total && old.header === header ? old : { total, header });
    };
    measure();
    // Do not change the observed elements' sizes in the observer delivery.
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    for (const element of [tree, body, head]) observer.observe(element);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      if (drag.current?.frame != null) cancelAnimationFrame(drag.current.frame);
    };
  }, [panel]);

  // Wide tree badges can require the shared 10 px horizontal scrollbar.
  const min = space.header + 2 * row + 10;
  const max = Math.max(min, space.total - TREE_MIN);
  const clamp = (height: number) => Math.max(min, Math.min(Math.round(height), max));
  const automatic = Math.min(space.total * 0.4, space.header + count * row + 8);
  const height = clamp(preview ?? saved ?? automatic);

  function cancelDrag() {
    if (drag.current?.frame != null) cancelAnimationFrame(drag.current.frame);
    drag.current = null;
    setPreview(null);
  }

  return <Box ref={section} style={{ height: space.total && count ? height : undefined }}
    sx={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
    <Box ref={title} sx={{ flexShrink: 0 }}>
      {count > 0 && <Box role="separator" aria-label="Signals height" aria-orientation="horizontal"
        tabIndex={0} aria-valuenow={height} aria-valuemin={min} aria-valuemax={max}
        aria-valuetext={height + ' pixels'} title="Drag to resize signals. Double-click to reset."
        onKeyDown={event => {
          let next: number;
          switch (event.key) {
            case 'ArrowUp': next = height + row; break;
            case 'ArrowDown': next = height - row; break;
            case 'Home': next = min; break;
            case 'End': next = max; break;
            default: return;
          }
          event.preventDefault();
          event.stopPropagation();
          signalsHeight.set(clamp(next));
        }}
        onDoubleClick={() => signalsHeight.set(null)}
        onPointerDown={event => {
          if (event.button !== 0 || drag.current) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          event.currentTarget.focus({ preventScroll: true });
          drag.current = { id: event.pointerId, start: height + event.clientY, next: height };
        }}
        onPointerMove={event => {
          const active = drag.current;
          if (!active || active.id !== event.pointerId) return;
          active.next = clamp(active.start - event.clientY);
          if (active.frame == null) active.frame = requestAnimationFrame(() => {
            active.frame = undefined;
            setPreview(active.next);
          });
        }}
        onPointerUp={event => {
          const active = drag.current;
          if (!active || active.id !== event.pointerId) return;
          if (active.start - event.clientY !== height || preview !== null) {
            signalsHeight.set(clamp(active.start - event.clientY));
          }
          cancelDrag();
        }}
        onLostPointerCapture={event => { if (drag.current?.id === event.pointerId) cancelDrag(); }}
        onPointerCancel={event => { if (drag.current?.id === event.pointerId) cancelDrag(); }}
        sx={{ height: 10, display: 'grid', placeItems: 'center', color: INK_MID,
          cursor: 'row-resize', touchAction: 'none', userSelect: 'none',
          background: 'linear-gradient(' + FIELD_BORDER_HOVER + ', ' + FIELD_BORDER_HOVER + ') center / 100% 1px no-repeat',
          '&::after': { content: '""', width: 36, height: 4, borderRadius: 1, bgcolor: 'currentColor' },
          '&:hover, &:active, &:focus-visible': { color: ACCENT },
          '&:focus-visible': { outline: '1px solid', outlineOffset: -1 } }} />}
      {header}
    </Box>
    {children}
  </Box>;
}
