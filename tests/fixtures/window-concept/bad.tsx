// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 — permanent NEGATIVE fixture of the window-concept guard
 * (tests/window-concept.node.test.ts). Every construct below must be reported;
 * the test pins the exact count per kind. Never imported by the app.
 *
 * The components are local stand-ins with the names the scan looks for, so the
 * file typechecks without dragging real shells into the fixture.
 */

import { useState, type ReactNode } from 'react';
import CloseIcon from '@mui/icons-material/Close';

function Dialog({ open, children }: { open: boolean; children?: ReactNode }) {
  return open ? <div role="dialog">{children}</div> : null;
}
function Modal({ open, children }: { open: boolean; children?: ReactNode }) {
  return open ? <div>{children}</div> : null;
}
function FloatingPanel({ title, panelId, options, children }: {
  title: string; panelId?: string; options?: { panelId?: string }; children?: ReactNode;
}) {
  return <section data-panel={panelId ?? options?.panelId} aria-label={title}>{children}</section>;
}
function IconButton({ children, ...rest }: { children?: ReactNode; onClick?: () => void; 'aria-label'?: string }) {
  return <span role="button" {...rest}>{children}</span>;
}
function Tooltip({ title, children }: { title: string; children: ReactNode }) {
  return <span title={title}>{children}</span>;
}

/** dialogs: 2, modals: 1 (W1/W4). */
export function BadDialogs() {
  return (
    <>
      <Dialog open>one</Dialog>
      <Dialog open>two</Dialog>
      <Modal open>three</Modal>
    </>
  );
}

/**
 * hoverOpeners: 4 (W6) — a direct opener, a state setter, an anchor, and a
 * local handler resolved one level deep (the SoundSegment `onEnter` shape).
 */
export function BadHover({ openMenu }: { openMenu: () => void }) {
  const [, setOpen] = useState(false);
  const [, setAnchorEl] = useState<HTMLElement | null>(null);
  const onEnter = (): void => {
    window.setTimeout(() => setOpen(true), 150);
  };
  return (
    <>
      <div onMouseEnter={() => openMenu()}>a</div>
      <div onPointerEnter={() => setOpen(true)}>b</div>
      <div onMouseOver={(e) => setAnchorEl(e.currentTarget)}>c</div>
      <div onMouseEnter={onEnter}>d</div>
    </>
  );
}

/**
 * fixedPaperWithClose: 2 (W1) — every `position: 'fixed'` in a file with a Close
 * icon is a hand-built window, counted ONE BY ONE: the second window below is a
 * finding of its own, not hidden behind the first. xLabels: 2 here (W12) —
 * "Close window" and a "Dismiss" outside a banner file.
 */
export function BadFixedPaper({ onClose }: { onClose: () => void }) {
  return (
    <div style={{ position: 'fixed', right: 8, top: 8 }}>
      <button type="button" aria-label="Close window" onClick={onClose}><CloseIcon /></button>
      <button type="button" aria-label="Dismiss" onClick={onClose}>x</button>
    </div>
  );
}

/** The second hand-built window of the same file (fixedPaperWithClose +1). */
export function BadFixedPaperTwo({ onClose }: { onClose: () => void }) {
  return (
    <div style={{ position: 'fixed', left: 8, bottom: 8 }}>
      <IconButton aria-label="Close" onClick={onClose}><CloseIcon /></IconButton>
    </div>
  );
}

/**
 * xLabels: 4 more (W12), found through the Close icon whatever the label says —
 * a missing name, an arbitrary one, one that cannot be read from the source,
 * and a wrapping Tooltip whose wording is not "Close".
 */
export function BadCloseControls({ onClose, label }: { onClose: () => void; label: string }) {
  return (
    <>
      <IconButton onClick={onClose}><CloseIcon /></IconButton>
      <IconButton aria-label="Shut" onClick={onClose}><CloseIcon /></IconButton>
      <IconButton aria-label={label} onClick={onClose}><CloseIcon /></IconButton>
      <Tooltip title="Close panel">
        <IconButton aria-label="Close" onClick={onClose}><CloseIcon /></IconButton>
      </Tooltip>
    </>
  );
}

/**
 * missingPanelId: 5 (W11) — no id at all; a spread that is not an object
 * literal (the id cannot be read from the source); an object-literal spread
 * whose `panelId` is NOT a top-level prop (`options.panelId`, Codex re-check
 * N2); and the same id twice through object-literal spreads — no spread counts,
 * so the duplicate cannot hide from the `panelId=` literal list. panelId
 * "dup-id" twice — a duplicate geometry key.
 */
export function BadPanels(props: { title: string; panelId?: string }) {
  return (
    <>
      <FloatingPanel title="No id">x</FloatingPanel>
      <FloatingPanel {...props}>w</FloatingPanel>
      <FloatingPanel title="Nested" {...{ options: { panelId: 'nested-id' } }}>n</FloatingPanel>
      <FloatingPanel {...{ title: 'Spread one', panelId: 'spread-dup' }}>s1</FloatingPanel>
      <FloatingPanel {...{ title: 'Spread two', panelId: 'spread-dup' }}>s2</FloatingPanel>
      <FloatingPanel title="First" panelId="dup-id">y</FloatingPanel>
      <FloatingPanel title="Second" panelId="dup-id">z</FloatingPanel>
    </>
  );
}

function Popover({ open, children }: { open: boolean; slotProps?: unknown; children?: ReactNode }) {
  return open ? <div>{children}</div> : null;
}

/**
 * handBuiltModal: 2 (W1/W4, plan-2578 fix 10) — a modal dialog built by hand
 * (`aria-modal` true, bare or `{true}`) instead of RvDialog: it has no X and no
 * window-stack entry. `aria-modal="false"` (a non-modal window) is no finding.
 * popoverDialog: 1 (W1/W2) — an anchored Popover that declares itself a dialog:
 * the USD / CAD Live menus were such "windows" without an X.
 */
export function BadHandBuilt({ open }: { open: boolean }) {
  return (
    <>
      <div role="dialog" aria-modal="true" style={{ inset: 0 }}>one</div>
      <div role="dialog" aria-modal={true}>two</div>
      <div role="dialog" aria-modal="false">not modal</div>
      <Popover open={open} slotProps={{ paper: { role: 'dialog', 'aria-label': 'Tool' } }}>menu</Popover>
    </>
  );
}
