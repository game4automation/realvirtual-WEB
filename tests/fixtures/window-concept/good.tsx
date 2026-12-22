// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 — permanent POSITIVE fixture of the window-concept guard
 * (tests/window-concept.node.test.ts). Nothing below may be reported. Never
 * imported by the app.
 *
 * What it pins as allowed: a `<Dialog` / `<Modal` / `<FloatingPanel` in a
 * COMMENT, hover that only shows a tooltip, highlights or prefetches, hover that
 * only closes, the exact label "Close", and a `<FloatingPanel` with its id —
 * an explicit `panelId=` prop, also beside a spread. A Close icon on an
 * X named "Close" by its `aria-label` or by the string title of the Tooltip that
 * wraps it, and a Close icon that is no X (the `startIcon` of a text button).
 */

import { useState, type ReactNode } from 'react';
import CloseIcon from '@mui/icons-material/Close';

function FloatingPanel({ title, panelId, children }: { title: string; panelId?: string; children?: ReactNode }) {
  return <section data-panel={panelId} aria-label={title}>{children}</section>;
}

function IconButton({ children, ...rest }: { children?: ReactNode; onClick?: () => void; 'aria-label'?: string }) {
  return <span role="button" {...rest}>{children}</span>;
}
function Tooltip({ title, children }: { title: string; children: ReactNode }) {
  return <span title={title}>{children}</span>;
}
function Button({ children, startIcon, onClick }: { children?: ReactNode; startIcon?: ReactNode; onClick?: () => void }) {
  return <span role="button" onClick={onClick}>{startIcon}{children}</span>;
}

const tooltipStore = { show: (_id: string) => {}, hide: (_id: string) => {} };
const plugin = { prefetch: () => Promise.resolve() };

// A comment that mentions <Dialog open>, <Modal open> and <FloatingPanel title="x"> is not code.

/** Hover allowed by W6: tooltip, highlight, invisible prefetch, closing. */
export function GoodHover() {
  const [, setHovering] = useState(false);
  const [, setHoveredIdx] = useState(-1);
  const [, setOpen] = useState(false);
  const onEnter = (): void => { void plugin.prefetch(); };
  return (
    <>
      <div onMouseEnter={() => setHovering(true)} onMouseLeave={() => setHovering(false)}>a</div>
      <div onPointerEnter={() => tooltipStore.show('tip')}>b</div>
      <div onMouseEnter={() => setHoveredIdx(2)}>c</div>
      <div onMouseEnter={onEnter}>d</div>
      <div onMouseEnter={() => setOpen(false)}>e</div>
    </>
  );
}

/** W12: the X is labelled exactly "Close"; the panel has a fixed id (W11). */
export function GoodWindow({ onClose }: { onClose: () => void }) {
  return (
    <FloatingPanel title="Good" panelId="good-window">
      <button type="button" aria-label="Close" onClick={onClose}>x</button>
    </FloatingPanel>
  );
}

/** W12 through the Close icon: named "Close" either way; a text button's startIcon is no X. */
export function GoodCloseControls({ onClose }: { onClose: () => void }) {
  return (
    <>
      <IconButton aria-label="Close" onClick={onClose}><CloseIcon /></IconButton>
      <Tooltip title="Close">
        <IconButton onClick={onClose}><CloseIcon /></IconButton>
      </Tooltip>
      <Button startIcon={<CloseIcon />} onClick={onClose}>Cancel</Button>
    </>
  );
}

/** W11: a spread is fine as long as the id is an explicit `panelId=` prop of the tag. */
export function GoodSpreadPanel(props: { title: string }) {
  return <FloatingPanel {...props} panelId="good-spread-window">s</FloatingPanel>;
}