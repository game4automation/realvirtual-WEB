// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Typography } from '@mui/material';
import type { RVViewer } from '../rv-viewer';
import { FloatingPanel } from './FloatingPanel';
import type { ParametricWindowTarget } from './parametric-window-store';
import { parametricDocument, resolveParametricAddress } from './tooltip/parametric-tooltip-target';
import ParametricValuesEditor from './rv-parametric-values-editor';
import { useChangeGatedTick } from '../../hooks/use-change-gated-tick';

/** The parametric opener's id (`PARAMETRIC_PANEL` in features/parametric-quick-edit.register). */
const PARAMETRIC_WINDOW_ID = 'parametric-quick-edit';

export default function ParametricWindow({ viewer, target, onClose }: {
  viewer: RVViewer; target: ParametricWindowTarget; onClose: () => void;
}) {
  // A committed edit (here, in the inspector or the tooltip) rebuilds the placement:
  // the family node is a NEW object with new Values. Re-render on the bake revision
  // like the inspector does, or the window keeps showing the old values
  // (nighttest 2026-11-08: RESET ALL in the inspector left the window at 4000/3000/2000).
  useChangeGatedTick({ read: () => viewer.bakeRegistry?.revision ?? 0, resetKey: target.address });
  const current = parametricDocument(viewer) === target.document
    && (viewer.currentModelRoot ?? viewer) === target.session;
  const node = current ? resolveParametricAddress(viewer, target.address) : null;
  const path = node && viewer.registry?.getPathForNode(node);
  if (!current) return null;
  const focusCanvas = () => {
    const canvas = viewer.renderer?.domElement;
    if (canvas) { if (!canvas.hasAttribute('tabindex')) canvas.tabIndex = 0; canvas.focus(); }
  };
  const close = () => { onClose(); focusCanvas(); };
  // X and Escape: `ui.panel.close` for exactly this family's window (plan-2578 P4,
  // multi-instance); `close` stays for the panel's own id and without the opener.
  return <FloatingPanel open title={target.title} panelId={target.panelId} role="dialog" aria-label={target.title}
    focusRequest={target.focusRequest} onClose={close} defaultWidth={420} defaultHeight={560} persistGeometry={false}
    registeredWindow={{ panelId: PARAMETRIC_WINDOW_ID, target: target.address, viewer, onClosed: focusCanvas }}>
    {node && path != null ? <ParametricValuesEditor viewer={viewer} value={node.userData.realvirtual?.ParametricComponent?.Values}
      nodePath={path} targetAddress={target.address} componentType="ParametricComponent" fieldName="Values" signalStore={null} />
      : <Typography role="status">Waiting for family...</Typography>}
  </FloatingPanel>;
}
