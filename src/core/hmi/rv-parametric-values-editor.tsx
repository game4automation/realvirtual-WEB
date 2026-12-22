// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Inspector shell for the shared parameter editor. Both asset and placement
 * edits dispatch registry commands; the target store owns rebuild status. */

import { lazy, Suspense, useCallback, useEffect, useSyncExternalStore } from 'react';
import { Box, Button, Typography } from '@mui/material';
import type { FieldRendererProps } from './rv-field-renderer-registry';
import { ERROR, FS, INK_LOW } from './shared-sx';
import { commandRegistry } from './rv-command-registry';
import { getNodeId } from '../engine/rv-node-id';
import type { Object3D } from 'three';
import {
  PARAMETRIC_COMPONENT_TYPE,
  parseParametricComponent,
  generatedFamilyOf,
  canRegenerate,
  type ParamValue,
} from '../engine/rv-parametric-component';
import { parametricStoreFor } from '../editor/rv-parametric-edit-store';
import { parametricPreviewFor } from '../editor/rv-parametric-preview-service';
import { createParametricPreviewHost } from '../editor/rv-parametric-preview';
import { getActiveAssetContext, getActiveAssetVersion, subscribeActiveAsset } from '../editor/active-asset-store';

import { placementTargetOf } from './rv-parametric-placement-target';
import { resolveParametricAddress } from './tooltip/parametric-tooltip-target';
import { pathInPlacedContent } from '../engine/rv-reference-scope';
import { ParametricCodeView } from './rv-parametric-code-view';
import { getViewLockPolicy, subscribeViewLockPolicy } from '../rv-view-lock-policy';

/** Shown instead of editable values for a family inside a placed asset in the asset editor. */
export const PLACED_FAMILY_IN_EDITOR_HINT = 'Part of a placed asset: change its parameters in the Layout Planner, or open the asset to edit its family.';
export const PARAMETERS_READONLY_HINT = 'Parameters cannot be changed here. Open the Asset Editor to edit this part, or change a placed part in the Layout Planner.';
export const GENERATED_FAMILY_HINT = 'Generated content: change the parameters of its family.';

const ParametricParamsEditor = lazy(() => import('./rv-parametric-params-editor').then(m => ({ default: m.ParametricParamsEditor })));

interface PlacedAncestorLookup {
  findPlacedAncestor?(node: Object3D): { id: string; root: Object3D } | null;
}

function plannerOf(viewer: FieldRendererProps['viewer']): PlacedAncestorLookup | null {
  const v = viewer as unknown as { getPlugin?: (id: string) => unknown } | null;
  return (v?.getPlugin?.('layout-planner') as PlacedAncestorLookup | undefined) ?? null;
}

type Status = { kind: 'idle' } | { kind: 'busy' } | { kind: 'error'; text: string };

export default function ParametricValuesField({ value, nodePath, viewer, maxParams, targetAddress }: FieldRendererProps & { maxParams?: number; targetAddress?: string }) {
  useSyncExternalStore(subscribeActiveAsset, getActiveAssetVersion);
  const readOnlyInspector = useSyncExternalStore(subscribeViewLockPolicy, getViewLockPolicy).readOnlyInspector;
  const mode = useSyncExternalStore(viewer?.modes?.subscribe ?? (() => () => {}), () => viewer?.modes?.activeMode ?? null);
  const node = viewer && targetAddress ? resolveParametricAddress(viewer, targetAddress) : viewer?.registry?.getNode(nodePath) ?? null;
  const raw = (node?.userData?.realvirtual as Record<string, unknown> | undefined)?.[PARAMETRIC_COMPONENT_TYPE];
  const parsed = parseParametricComponent(raw);
  const ctx = getActiveAssetContext();
  const inAssetEditor = !!ctx && ctx.viewer === viewer && mode === 'editor';
  const placement = inAssetEditor ? null : placementTargetOf(node, plannerOf(viewer));
  const store = node && viewer ? parametricStoreFor(viewer, node, inAssetEditor ? ctx!.doc : undefined) : null;
  const state = useSyncExternalStore(store?.subscribe ?? (() => () => {}), store?.getSnapshot ?? (() => null));
  const preview = store ? parametricPreviewFor(store) : null;
  useEffect(() => () => preview?.cancel(), [preview]);
  const status: Status = state?.error ? { kind: 'error', text: state.error }
    : (state?.busy || state?.previewBusy) ? { kind: 'busy' } : { kind: 'idle' };
  // In the asset editor a family INSIDE a placed asset is baked content without its
  // `_Parts`: `editor.setParametricParams` cannot regenerate it and failed with
  // "has no _Parts child" (nighttest 2026-11-08). Read-only with a hint instead.
  const placedInEditor = inAssetEditor && !!viewer
    && pathInPlacedContent((node && viewer.registry?.getPathForNode(node)) || nodePath, viewer.registry ?? null);
  const readonlyHint = placedInEditor ? PLACED_FAMILY_IN_EDITOR_HINT
    : node && generatedFamilyOf(node) ? GENERATED_FAMILY_HINT
    : readOnlyInspector || (!inAssetEditor && !placement) ? PARAMETERS_READONLY_HINT : null;
  const editable = parsed.ok && readonlyHint === null;
  const values = (value && typeof value === 'object' ? value : {}) as Record<string, ParamValue>;

  const commit = useCallback(async (patch: Record<string, unknown> | 'defaults') => {
    if (!parsed.ok) return;
    preview?.cancel();
    const next = patch === 'defaults'
      ? Object.fromEntries(parsed.value.Params.map((p) => [p.Name, p.Default]))
      : patch;
    const active = getActiveAssetContext();
    if (!active || active.viewer !== viewer || viewer?.modes?.activeMode !== 'editor') {
      const famNode = viewer && targetAddress ? resolveParametricAddress(viewer, targetAddress) : viewer?.registry?.getNode(nodePath) ?? null;
      const target = placementTargetOf(famNode, plannerOf(viewer));
      if (!target || !viewer) return;
      // The NodeId names the family unambiguously (a root family has relPath '').
      const family = (famNode && getNodeId(famNode)) || target.family || null;
      try {
        const res = await commandRegistry.execute<{ status: string; generatorRuns: number; variantBakes: number }>(
          'layout.setParams', { id: target.id, values: JSON.stringify(next), family }, { origin: 'ui', viewer });
        if (!res.ok) store?.update({ busy: false, pending: false, error: res.reason });
      } catch (e) {
        store?.update({ busy: false, pending: false, error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }
    try {
      const address = node && viewer?.registry?.getAddressForNode(node);
      if (!address || !viewer) return;
      const result = await commandRegistry.execute('editor.setParametricParams', { address, values: JSON.stringify(next) }, { origin: 'ui', viewer });
      if (!result.ok) store?.update({ busy: false, pending: false, error: result.reason });
    }
    catch (e) { store?.update({ busy: false, pending: false, error: e instanceof Error ? e.message : String(e) }); }
  }, [nodePath, node, parsed, viewer, store, preview, targetAddress]);

  const stopAndApply = useCallback(async () => {
    if (!viewer || !store || !store.getSnapshot().pending) return;
    try {
      // Stop = pause, then reset. The deferred queue applies only at a standstill
      // (`canRegenerate`: runtime paused AND simTime 0). A reset alone keeps a
      // RUNNING simulation running (simTime grows again at once), so in the
      // planner — where the simulation runs by default — the edit never applied
      // (nighttest 2026-11-08).
      const paused = await commandRegistry.execute('sim.playPause', { paused: true }, { origin: 'ui', viewer });
      if (!paused.ok) { store.update({ pending: false, busy: false, error: paused.reason }); return; }
      const result = await commandRegistry.execute('sim.reset', {}, { origin: 'ui', viewer });
      if (!result.ok) store.update({ pending: false, busy: false, error: result.reason });
    } catch (e) {
      store.update({ pending: false, busy: false, error: e instanceof Error ? e.message : String(e) });
    }
  }, [viewer, store]);

  if (!parsed.ok) {
    return (
      <Box sx={{ px: 1, py: 0.5 }}>
        <Typography sx={{ fontSize: FS.label, color: ERROR }}>Invalid family: {parsed.errors.join('; ')}</Typography>
      </Box>
    );
  }
  const fam = parsed.value;

  return (
    <Box data-testid="rv-parametric-mask">
      {readonlyHint && (
        <Typography role="note" data-testid={placedInEditor ? 'rv-parametric-placed-hint' : 'rv-parametric-readonly-hint'}
          sx={{ px: 1, pb: 0.5, fontSize: FS.label, color: INK_LOW, whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{readonlyHint}</Typography>
      )}
      {editable && maxParams === undefined && <Button size="small" onClick={() => { void commit('defaults'); }}>Reset all</Button>}
      <Suspense fallback={<Typography>Loading parameters...</Typography>}>
        <ParametricParamsEditor defs={maxParams === undefined ? fam.Params : fam.Params.slice(0, maxParams)} compact={maxParams !== undefined} values={values} state={state} disabled={!editable}
          onEdit={patch => { void commit(patch); }} onStopApply={() => { void stopAndApply(); }}
          onDraft={patch => {
            // The standard editor owns the pointer draft even when geometry
            // cannot be previewed. Release still dispatches the deferred edit.
            if (preview && viewer && node && store && canRegenerate(viewer)) {
              preview.draft(patch, () => createParametricPreviewHost(viewer, node, store));
            }
          }} onCancel={() => preview?.cancel()} details={inAssetEditor && state?.buildInfo ? <Typography data-testid="rv-parametric-build-info" sx={{ px: 1, fontSize: FS.label }}>
            {/* Build statistics only: the code and variant hashes say nothing to a user. */}
            {state.buildInfo}
          </Typography> : undefined} />
      </Suspense>
      {inAssetEditor && maxParams === undefined && <ParametricCodeView key={node?.uuid ?? nodePath} code={fam.Code} />}
      {status.kind === 'busy' && (
        <Typography aria-live="polite" sx={{ px: 1, pt: 0.5, fontSize: FS.label, color: INK_LOW }}>Generating…</Typography>
      )}
    </Box>
  );
}
