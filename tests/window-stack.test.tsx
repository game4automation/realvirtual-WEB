// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 §9.2 — the shared window stack (`src/core/hmi/window-stack.ts`,
 * contract ui-surfaces W8/W10): one Escape order, one z order.
 *
 * Unit cases drive the module directly; the MUI cases render REAL MUI dialogs
 * and menus over a real FloatingPanel, because the Escape split between MUI
 * (which stops propagation, or swallows nothing when forced) and the stack's
 * single bubble-phase window listener is exactly what the plan's review found
 * broken (SOL-2/3, R2-1).
 */

import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Dialog, DialogContent, DialogTitle, Menu, MenuItem } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import {
  _resetWindowStack, entryContext, entryLayer, entryPaintOrder, floatingBand, isEscapeClaimed, pushWindow, raiseWindow,
  setFloatingBandMobile, stackEntries, topEntry, trackFloating, windowZ, type PaintContext,
} from '../src/core/hmi/window-stack';
import { DROPDOWN_Z_INDEX } from '../src/core/hmi/action-group';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { LeftPanel } from '../src/core/hmi/LeftPanel';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { RVViewer } from '../src/core/rv-viewer';
import { SelectionManager } from '../src/core/engine/rv-selection-manager';
import { rvDarkTheme } from '../src/core/hmi/theme';
import {
  ANCHORED_POPOVER_ZINDEX, CONNECT_NOTICE_ZINDEX, FLOATING_BAND_DESKTOP, FLOATING_BAND_MOBILE, HMI_SHELL_ZINDEX,
  MODAL_ZINDEX, PROJECTS_DASHBOARD_ZINDEX, SNAP_PICKER_ZINDEX, TOOLTIP_ZINDEX, WELCOME_OVERLAY_ZINDEX,
} from '../src/core/hmi/layout-constants';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

const press = (target: EventTarget = window, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(e); });
  return e;
};

beforeEach(() => { _resetWindowStack(); });
afterEach(() => { cleanup(); _resetWindowStack(); document.body.innerHTML = ''; });

describe('window stack — unit (W8)', () => {
  it('Escape closes exactly the top entry, then the next; removal takes an entry out', () => {
    const closed: string[] = [];
    // A closed window leaves the stack the way a host does it: its close removes its entry.
    const offA: () => void = pushWindow({ id: 'a', kind: 'floating', close: () => { closed.push('a'); offA(); } });
    const offB: () => void = pushWindow({ id: 'b', kind: 'floating', close: () => { closed.push('b'); offB(); } });
    const e = press();
    expect(closed).toEqual(['b']);
    expect(e.defaultPrevented).toBe(true);
    press();
    expect(closed).toEqual(['b', 'a']);
    expect(stackEntries()).toEqual([]);
    offA(); // removing an entry that is already gone is harmless
    // An empty stack leaves Escape alone.
    expect(press().defaultPrevented).toBe(false);
  });

  it('menus, popovers, dialogs and overlays close before any floating window, whatever the open order', () => {
    const closed: string[] = [];
    const offMenu = pushWindow({ id: 'menu', kind: 'menu', close: () => { closed.push('menu'); offMenu(); } });
    pushWindow({ id: 'win', kind: 'floating', close: () => { closed.push('win'); } });
    expect(topEntry()?.id).toBe('menu');
    press();
    press();
    expect(closed).toEqual(['menu', 'win']);
  });

  it('nothing closes on defaultPrevented, in an editable field outside a dialog, or while composing (IME)', () => {
    const close = vi.fn();
    pushWindow({ id: 'win', kind: 'floating', close });

    const prevented = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    prevented.preventDefault();
    act(() => { window.dispatchEvent(prevented); });

    for (const html of ['<input />', '<textarea></textarea>', '<div contenteditable="true"></div>', '<select></select>']) {
      const host = document.createElement('div');
      host.innerHTML = html;
      document.body.appendChild(host);
      press(host.firstElementChild!);
    }
    press(window, { isComposing: true });
    expect(close).not.toHaveBeenCalled();

    // A checkbox or a button is not a text field: Escape there closes the window.
    const box = document.createElement('input'); box.type = 'checkbox'; document.body.appendChild(box);
    press(box);
    expect(close).toHaveBeenCalledOnce();
  });

  it('an entry owned by MUI swallows Escape: nothing below closes, the dialog itself is MUI\'s', () => {
    const below = vi.fn(); const dialog = vi.fn();
    pushWindow({ id: 'win', kind: 'floating', close: below });
    pushWindow({ id: 'dlg', kind: 'dialog', ownedByMui: true, close: dialog });
    const e = press();
    expect(e.defaultPrevented).toBe(true);
    expect(below).not.toHaveBeenCalled();
    expect(dialog).not.toHaveBeenCalled();
  });

  it('isEscapeClaimed: true when prevented, when any entry exists, or inside a MUI modal', () => {
    const plain = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    expect(isEscapeClaimed(plain)).toBe(false);
    const off = pushWindow({ id: 'p', kind: 'popover', close: () => {} });
    expect(isEscapeClaimed(plain)).toBe(true);
    off();
    expect(isEscapeClaimed(plain)).toBe(false);
    const prevented = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    prevented.preventDefault();
    expect(isEscapeClaimed(prevented)).toBe(true);
  });

  it('a local consumer that prevents Escape keeps the window open and selection.clear out', () => {
    const close = vi.fn();
    pushWindow({ id: 'win', kind: 'floating', close });
    const sm = new SelectionManager();
    sm.init({ highlighter: { highlightSelection: vi.fn(), clearSelection: vi.fn() },
      registry: { getNode: () => ({}) }, emit: vi.fn() } as never);
    sm.select('Robot/Axis1');

    // A field-level handler consumes the key first (local consumer).
    const field = document.createElement('div');
    document.body.appendChild(field);
    field.addEventListener('keydown', (e) => { if (e.key === 'Escape') e.preventDefault(); });
    press(field);
    expect(close).not.toHaveBeenCalled();
    expect(sm.count).toBe(1);

    // Unconsumed: the stack closes the window; selection.clear sees the claim and waits.
    press(document.body);
    expect(close).toHaveBeenCalledOnce();
    expect(sm.count).toBe(1);

    // Nothing on the stack any more: now Escape clears the selection.
    _resetWindowStack();
    press(document.body);
    expect(sm.count).toBe(0);
    sm.dispose?.();
  });
});

describe('window stack — Escape follows the paint layer (W8, Codex P2-4)', () => {
  const closer = (closed: string[], id: string) => {
    let off: () => void = () => {};
    return { id, close: () => { closed.push(id); off(); }, bind(o: () => void) { off = o; } };
  };
  // Every surface in this block paints inside the HMI shell, as the real ones do.
  const push = (closed: string[], id: string, kind: Parameters<typeof pushWindow>[0]['kind'], layer?: number) => {
    const c = closer(closed, id);
    c.bind(pushWindow(layer === undefined
      ? { id, kind, close: c.close }
      : { id, kind, layer, context: 'shell', close: c.close }));
    return c;
  };

  it('a popover painted BELOW the floating band waits for the window painted over it', () => {
    const closed: string[] = [];
    trackFloating('win'); push(closed, 'win', 'floating');
    push(closed, 'anchored-popover', 'popover', ANCHORED_POPOVER_ZINDEX); // opened later, paints at 1250
    expect(topEntry()?.id).toBe('win');
    press(); press();
    expect(closed).toEqual(['win', 'anchored-popover']);
  });

  it('a surface painted ABOVE the floating band closes first, whatever opened first', () => {
    // The snap picker (2500) paints above the desktop floating band. (Set Position, the
    // former example at 2000, is a floating window since plan-2578 P3.)
    for (const pickerFirst of [true, false]) {
      _resetWindowStack();
      const closed: string[] = [];
      if (pickerFirst) push(closed, 'snap-picker', 'popover', SNAP_PICKER_ZINDEX);
      trackFloating('win'); push(closed, 'win', 'floating');
      if (!pickerFirst) push(closed, 'snap-picker', 'popover', SNAP_PICKER_ZINDEX);
      press(); press();
      expect(closed).toEqual(['snap-picker', 'win']);
    }
  });

  it('a notice appearing AFTER the Projects dashboard paints beneath it and does not take its Escape', () => {
    const closed: string[] = [];
    push(closed, 'projects-dashboard', 'overlay', PROJECTS_DASHBOARD_ZINDEX);
    push(closed, 'connect-notice', 'popover', CONNECT_NOTICE_ZINDEX); // appears later, z 9400
    expect(topEntry()?.id).toBe('projects-dashboard');
    press();
    expect(closed).toEqual(['projects-dashboard']);
    press();
    expect(closed).toEqual(['projects-dashboard', 'connect-notice']);
  });

  it('mobile: the floating band moves above the snap picker, and the Escape order with it', () => {
    const closed: string[] = [];
    trackFloating('win'); push(closed, 'win', 'floating');
    push(closed, 'snap-picker', 'popover', SNAP_PICKER_ZINDEX);
    expect(topEntry()?.id).toBe('snap-picker');        // desktop: 2500 over 1500
    setFloatingBandMobile(true);
    expect(topEntry()?.id).toBe('win');                // mobile: 10100 over 2500
    press();
    expect(closed).toEqual(['win']);
    setFloatingBandMobile(false);
    press();
    expect(closed).toEqual(['win', 'snap-picker']);
  });

  it('equal layers: the newer — or the raised — floating window closes first', () => {
    const closed: string[] = [];
    trackFloating('a'); push(closed, 'a', 'floating');
    trackFloating('b'); push(closed, 'b', 'floating');
    raiseWindow('a');
    press();
    expect(closed).toEqual(['a']);
  });

  it('an entry without a declared layer ranks in the modal band, above every window', () => {
    expect(entryLayer({ id: 'm', kind: 'menu', close: () => {} })).toBe(MODAL_ZINDEX);
    expect(entryLayer({ id: 'p', kind: 'popover', layer: () => 1234, context: 'shell', close: () => {} })).toBe(1234);
  });
});

describe('window stack — paint contexts: the HMI shell vs document.body (W8, Codex re-check N1)', () => {
  const pushIn = (closed: string[], id: string, kind: Parameters<typeof pushWindow>[0]['kind'], layer: number, context: PaintContext) => {
    let off: () => void = () => {};
    off = pushWindow({ id, kind, layer, context, close: () => { closed.push(id); off(); } });
  };
  const pushFloating = (closed: string[], id: string) => {
    trackFloating(id);
    let off: () => void = () => {};
    off = pushWindow({ id, kind: 'floating', close: () => { closed.push(id); off(); } });
  };

  it('a body-portalled popover (Sound, z 10000) closes before a mobile window (shell 10100) and Projects (shell 10500)', () => {
    // Every open order: the popover paints above the whole shell, so it goes first.
    for (const popoverFirst of [true, false]) {
      _resetWindowStack();
      setFloatingBandMobile(true);
      const closed: string[] = [];
      if (popoverFirst) pushIn(closed, 'sound-volume', 'popover', DROPDOWN_Z_INDEX, 'body');
      pushFloating(closed, 'win');
      pushIn(closed, 'projects-dashboard', 'overlay', PROJECTS_DASHBOARD_ZINDEX, 'shell');
      if (!popoverFirst) pushIn(closed, 'sound-volume', 'popover', DROPDOWN_Z_INDEX, 'body');
      expect(topEntry()?.id).toBe('sound-volume');
      press(); press(); press();
      // Inside the shell the local z decides: Projects (10500) over the mobile window (10100).
      expect(closed).toEqual(['sound-volume', 'projects-dashboard', 'win']);
    }
  });

  it('the raw numbers would say otherwise: the shell entries have the higher local z', () => {
    setFloatingBandMobile(true);
    trackFloating('win');
    const win = { id: 'win', kind: 'floating' as const, close: () => {} };
    const sound = { id: 's', kind: 'popover' as const, layer: DROPDOWN_Z_INDEX, context: 'body' as const, close: () => {} };
    expect(entryLayer(win)).toBeGreaterThan(entryLayer(sound));
    expect(entryPaintOrder(win)).toEqual([HMI_SHELL_ZINDEX, 0, FLOATING_BAND_MOBILE.min]);
    expect(entryPaintOrder(sound)).toEqual([DROPDOWN_Z_INDEX, 1, 0]);
  });

  it('a body portal BELOW the shell z waits for every shell surface, even one with a low local z', () => {
    const closed: string[] = [];
    pushIn(closed, 'low-body', 'popover', HMI_SHELL_ZINDEX - 100, 'body');
    pushIn(closed, 'anchored-popover', 'popover', ANCHORED_POPOVER_ZINDEX, 'shell');
    pushFloating(closed, 'win');
    press(); press(); press();
    expect(closed).toEqual(['win', 'anchored-popover', 'low-body']);
  });

  it('on the shell\'s own z a body portal paints later, so it closes first', () => {
    const closed: string[] = [];
    pushIn(closed, 'body-at-shell-z', 'popover', HMI_SHELL_ZINDEX, 'body');
    pushIn(closed, 'snap-picker', 'popover', SNAP_PICKER_ZINDEX, 'shell');
    press();
    expect(closed).toEqual(['body-at-shell-z']);
  });

  it('body portals compare their own z: Welcome (body) before Projects (shell), a MUI dialog before Welcome', () => {
    const closed: string[] = [];
    pushIn(closed, 'projects-dashboard', 'overlay', PROJECTS_DASHBOARD_ZINDEX, 'shell');
    pushIn(closed, 'demo-welcome', 'overlay', WELCOME_OVERLAY_ZINDEX, 'body');
    expect(topEntry()?.id).toBe('demo-welcome');
    const offDialog = pushWindow({ id: 'dlg', kind: 'dialog', ownedByMui: true, close: () => {} });
    expect(topEntry()?.id).toBe('dlg'); // no layer: the modal band, body
    offDialog();
    press(); press();
    expect(closed).toEqual(['demo-welcome', 'projects-dashboard']);
  });

  it('contexts: a floating window is always the shell; an entry without a layer is the body modal band', () => {
    expect(entryContext({ id: 'f', kind: 'floating', close: () => {} })).toBe('shell');
    expect(entryContext({ id: 'm', kind: 'menu', close: () => {} })).toBe('body');
    expect(entryPaintOrder({ id: 'm', kind: 'menu', close: () => {} })).toEqual([MODAL_ZINDEX, 1, 0]);
    expect(entryContext({ id: 'p', kind: 'popover', layer: 1, context: 'shell', close: () => {} })).toBe('shell');
  });
});

describe('window stack — z bands (W8, R2-3)', () => {
  it('raiseWindow stays inside the floating band and renormalises instead of climbing', () => {
    const offs = Array.from({ length: 5 }, (_, i) => trackFloating(`w${i}`));
    expect(windowZ('w0')).toBe(FLOATING_BAND_DESKTOP.min);
    expect(windowZ('w4')).toBe(FLOATING_BAND_DESKTOP.min + 4);
    // A thousand raises never leave the band.
    for (let i = 0; i < 1000; i++) raiseWindow(`w${i % 5}`);
    for (let i = 0; i < 5; i++) {
      const z = windowZ(`w${i}`)!;
      expect(z).toBeGreaterThanOrEqual(FLOATING_BAND_DESKTOP.min);
      expect(z).toBeLessThanOrEqual(FLOATING_BAND_DESKTOP.min + 4);
    }
    expect(raiseWindow('w2')).toBe(FLOATING_BAND_DESKTOP.min + 4);
    // A close renormalises: the band floor is used again.
    offs[0]();
    const zs = ['w1', 'w2', 'w3', 'w4'].map((id) => windowZ(id)!).sort((a, b) => a - b);
    expect(zs).toEqual([1500, 1501, 1502, 1503]);
    expect(windowZ('w0')).toBeUndefined();
  });

  it('even more windows than the band holds stay inside it: the oldest share the floor, the newest has the ceiling', () => {
    for (let i = 0; i < 450; i++) trackFloating(`many${i}`);
    expect(windowZ('many449')).toBe(FLOATING_BAND_DESKTOP.max);
    expect(windowZ('many448')).toBe(FLOATING_BAND_DESKTOP.max - 1);
    expect(windowZ('many0')).toBe(FLOATING_BAND_DESKTOP.min);
    expect(windowZ('many50')).toBe(FLOATING_BAND_DESKTOP.min);
    expect(windowZ('many51')).toBe(FLOATING_BAND_DESKTOP.min + 1);
  });

  it('beyond capacity a raise still changes the PAINT order, and Escape closes what paints on top (Codex P3-4)', () => {
    const N = 450;
    const closed: string[] = [];
    const ids = Array.from({ length: N }, (_, i) => `sat${i}`);
    for (const id of ids) {
      const offZ = trackFloating(id);
      let offEsc: () => void = () => {};
      offEsc = pushWindow({ id, kind: 'floating', close: () => { closed.push(id); offEsc(); offZ(); } });
    }
    const open = () => ids.filter((id) => windowZ(id) !== undefined);
    /** The window that PAINTS on top: highest z; z must be its own (no tie at the top). */
    const painted = () => {
      const zs = open().map((id) => [id, windowZ(id)!] as const);
      const max = Math.max(...zs.map(([, z]) => z));
      const top = zs.filter(([, z]) => z === max);
      expect(top, 'one window alone at the top z').toHaveLength(1);
      return top[0][0];
    };
    const inBand = () => open().every((id) => {
      const z = windowZ(id)!;
      return z >= FLOATING_BAND_DESKTOP.min && z <= FLOATING_BAND_DESKTOP.max;
    });

    // Saturated. Raise windows from the shared floor and from the middle: each one
    // then paints above every other window — not only first on the Escape stack.
    for (const id of ['sat0', 'sat30', 'sat200', 'sat449', 'sat10']) {
      raiseWindow(id);
      expect(painted()).toBe(id);
      expect(windowZ(id)).toBe(FLOATING_BAND_DESKTOP.max);
      expect(topEntry()?.id).toBe(id);
      expect(inBand()).toBe(true);
    }
    // Every window above the floor paints in stack order: distinct, increasing z.
    const aboveFloor = open().map((id) => windowZ(id)!).filter((z) => z > FLOATING_BAND_DESKTOP.min);
    expect(new Set(aboveFloor).size).toBe(aboveFloor.length);

    // Close after saturation: each Escape closes exactly the window painted on top,
    // the raised ones first (last raised first), down to below capacity and beyond.
    const expected: string[] = [];
    for (let k = 0; k < 120; k++) {
      const top = painted();
      expected.push(top);
      press();
      expect(closed.at(-1)).toBe(top);
      expect(inBand()).toBe(true);
    }
    expect(closed).toEqual(expected);
    expect(closed.slice(0, 5)).toEqual(['sat10', 'sat449', 'sat200', 'sat30', 'sat0']);
    // Below capacity again: every window has its own z, renormalised from the floor.
    expect(open()).toHaveLength(N - 120);
    const zs = open().map((id) => windowZ(id)!).sort((a, b) => a - b);
    expect(zs).toEqual(Array.from({ length: N - 120 }, (_, i) => FLOATING_BAND_DESKTOP.min + i));
  });

  it('a viewport change moves every open window into the mobile band, order kept, and back', () => {
    trackFloating('a'); trackFloating('b'); trackFloating('c');
    raiseWindow('a');
    const order = () => ['a', 'b', 'c'].sort((x, y) => windowZ(x)! - windowZ(y)!);
    expect(order()).toEqual(['b', 'c', 'a']);
    setFloatingBandMobile(true);
    expect(floatingBand()).toEqual(FLOATING_BAND_MOBILE);
    expect(windowZ('b')).toBe(FLOATING_BAND_MOBILE.min);
    expect(order()).toEqual(['b', 'c', 'a']);
    setFloatingBandMobile(false);
    expect(windowZ('b')).toBe(FLOATING_BAND_DESKTOP.min);
    expect(order()).toEqual(['b', 'c', 'a']);
  });

  it('the theme puts MUI modals and tooltips above every band (modal 10700, tooltip 10800)', () => {
    expect(rvDarkTheme.zIndex.modal).toBe(MODAL_ZINDEX);
    expect(rvDarkTheme.zIndex.tooltip).toBe(TOOLTIP_ZINDEX);
    expect(MODAL_ZINDEX).toBeGreaterThan(FLOATING_BAND_MOBILE.max);
    expect(TOOLTIP_ZINDEX).toBeGreaterThan(MODAL_ZINDEX);
  });
});

// ─── Real MUI over a real FloatingPanel ────────────────────────────────

function Scene({ dialog, forced = false, withMenu = false, onPanelClose, onDialogClose, onMenuClose }: {
  dialog: boolean; forced?: boolean; withMenu?: boolean;
  onPanelClose: () => void; onDialogClose: () => void; onMenuClose?: () => void;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <ThemeProvider theme={rvDarkTheme}>
      <FloatingPanel open title="Panel" panelId="stack-test-panel" role="dialog" aria-label="Panel"
        anchorToClick={false} persistGeometry={false} onClose={onPanelClose}>
        <div>panel body</div>
      </FloatingPanel>
      <Dialog open={dialog} disableEscapeKeyDown={forced} onClose={() => onDialogClose()} aria-labelledby="dlg-title">
        <DialogTitle id="dlg-title">Dialog</DialogTitle>
        <DialogContent>
          <button type="button" onClick={(e) => setAnchor(e.currentTarget)}>Open menu</button>
          {withMenu && (
            <Menu open={!!anchor} anchorEl={anchor} onClose={() => { onMenuClose?.(); setAnchor(null); }}>
              <MenuItem>Item</MenuItem>
            </Menu>
          )}
        </DialogContent>
      </Dialog>
    </ThemeProvider>
  );
}

describe('window stack — real MUI dialogs over a FloatingPanel (W8, SOL-2/3)', () => {
  it('Escape in a MUI dialog closes only the dialog, not the floating window below', () => {
    const panel = vi.fn(); const dialog = vi.fn();
    render(<Scene dialog onPanelClose={panel} onDialogClose={dialog} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Open menu' }), { key: 'Escape' });
    expect(dialog).toHaveBeenCalledOnce();
    expect(panel).not.toHaveBeenCalled();
  });

  it('a forced dialog (disableEscapeKeyDown) over a floating window: Escape closes nothing', () => {
    const panel = vi.fn(); const dialog = vi.fn();
    render(<Scene dialog forced onPanelClose={panel} onDialogClose={dialog} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Open menu' }), { key: 'Escape' });
    expect(dialog).not.toHaveBeenCalled();
    expect(panel).not.toHaveBeenCalled();
  });

  it('a menu inside a dialog: the first Escape closes the menu only, the next the dialog', () => {
    const panel = vi.fn(); const dialog = vi.fn(); const menu = vi.fn();
    render(<Scene dialog withMenu onPanelClose={panel} onDialogClose={dialog} onMenuClose={menu} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }));
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Item' }), { key: 'Escape' });
    expect(menu).toHaveBeenCalledOnce();
    expect(dialog).not.toHaveBeenCalled();
    expect(panel).not.toHaveBeenCalled();
  });

  it('without a dialog the floating window closes on Escape (the stack owns it)', () => {
    const panel = vi.fn(); const dialog = vi.fn();
    render(<Scene dialog={false} onPanelClose={panel} onDialogClose={dialog} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(panel).toHaveBeenCalledOnce();
  });
});

describe('docked windows never close on Escape (W8)', () => {
  it('a LeftPanel takes no stack entry', () => {
    const onClose = vi.fn();
    // LeftPanel reads the viewport insets (left-panel manager, editor state) through the viewer context.
    const viewer = { leftPanelManager: new LeftPanelManager(), getPlugin: () => undefined } as unknown as RVViewer;
    render(
      <ThemeProvider theme={rvDarkTheme}>
        <RVViewerProvider value={viewer}>
          <LeftPanel title="Hierarchy" onClose={onClose}><div>tree</div></LeftPanel>
        </RVViewerProvider>
      </ThemeProvider>,
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(stackEntries()).toEqual([]);
    // Its X still closes it, labelled "Close" (W12).
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
