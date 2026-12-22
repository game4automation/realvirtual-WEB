// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Box, ButtonBase, Popover, Typography, useMediaQuery } from '@mui/material';
import { WarningAmber } from '@mui/icons-material';
import { useTheme } from '@mui/material/styles';
import { getConnectSnapshot, subscribeConnectStore, isModelManagedInterfaceType } from '../connect-state';
import type { ConnectInterface } from '../connect-types';
import { FS, ICON_SIZE, INK_MID, NUMERIC_SX } from '../shared-sx';
import { ISA_AMBER } from '../isa-colors';
import { ConnectAutoMapSection } from '../ConnectAutoMapSection';
import { AddressTableImportDialog, FillAddressesDialog } from '../ConnectAddressSourceDialogs';

/** This owner outlives the popover and its transition (W10). */
export function MappingChip({ iface }: { iface: ConnectInterface }) {
  const snap = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [exiting, setExiting] = useState(false);
  const pending = useRef<'fill' | 'import' | null>(null);
  const [dialog, setDialog] = useState<'fill' | 'import' | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const theme = useTheme();
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const exitDuration = reducedMotion ? 0 : theme.transitions.duration.leavingScreen;
  useEffect(() => {
    if (!exiting) return;
    const timer = setTimeout(() => setExiting(false), exitDuration + 50);
    return () => clearTimeout(timer);
  }, [exiting, exitDuration]);
  useEffect(() => {
    if (anchor || exiting || !pending.current) return;
    // Continue after the popover has unmounted and restored focus.
    const request = pending.current;
    pending.current = null;
    setDialog(request);
  }, [anchor, exiting]);
  useEffect(() => () => { pending.current = null; }, []);
  const closePopover = () => { setExiting(true); setAnchor(null); };
  const openPopover = (element: HTMLElement) => {
    pending.current = null; setExiting(false); setAnchor(element);
  };
  const report = snap.reconcileReports?.[iface.id];
  const problems = report?.entries.filter(entry => !['mapped', 'plc-only'].includes(entry.category)).length ?? 0;
  const attention = problems > 0 ? `${problems} need attention` : undefined;
  const closeDialog = () => { setDialog(null); trigger.current?.focus(); };
  if (isModelManagedInterfaceType(iface.type)) return null;
  return <>
    <ButtonBase ref={trigger} aria-label="Signal mapping" title={attention} aria-expanded={!!anchor}
      sx={{ flexShrink: 0, gap: 0.5, color: problems > 0 ? ISA_AMBER : INK_MID }}
      onClick={e => openPopover(e.currentTarget)}>
      {problems > 0 && <WarningAmber role="img" aria-hidden={false} aria-label={attention} sx={{ fontSize: ICON_SIZE.sm }} />}
      <Typography component="span" sx={{ fontSize: FS.label, ...NUMERIC_SX }}>
        {`${report?.counts.mapped ?? 0}/${report?.entries.length ?? 0} mapped`}
      </Typography>
    </ButtonBase>
    {(anchor || exiting) && <Popover open={!!anchor} anchorEl={anchor} onClose={closePopover}
      transitionDuration={{ enter: reducedMotion ? 0 : theme.transitions.duration.enteringScreen, exit: exitDuration }}
      slotProps={{ transition: { onExited: () => setExiting(false) } }}>
      <Box><ConnectAutoMapSection iface={iface} onAddressDialog={kind => {
        pending.current = kind;
        closePopover();
      }} /></Box>
    </Popover>}
    {dialog === 'fill' && <FillAddressesDialog open iface={iface} onClose={closeDialog} />}
    {dialog === 'import' && <AddressTableImportDialog open iface={iface} onClose={closeDialog} />}
  </>;
}
