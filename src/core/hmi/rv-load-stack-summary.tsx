// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useReducer } from 'react';
import { Box, Typography } from '@mui/material';
import type { Object3D } from 'three';
import { applySchema, getSchemaDefaults } from '../engine/rv-component-registry';
import { RVLoadStack } from '../engine/rv-load-stack';
import { loadStackDataPaths, loadStackLayout, summarizeLoadStackData } from '../engine/rv-load-stack-layout';
import { getMUDataDocumentAccess, subscribeMUDataChanges } from '../engine/rv-mu-data-doc-access';
import { loadMuDataDocumentConfig } from '../engine/rv-mu-data-doc-store';
import type { MUDataDocumentConfig } from '../engine/rv-mu-data-doc-types';
import { getMuSource } from '../engine/rv-source';
import { getActiveAssetContext, subscribeActiveAsset } from '../editor/active-asset-store';
import type { SectionContentProps } from './rv-section-content-registry';
import { InspectorRow } from './rv-inspector-row';
import { InspectorSubheader } from './rv-inspector-blocks';
import { FS, INK_LOW, DIVIDER } from './shared-sx';

const ROOT_PATH = Object.freeze([]);
const swatch = (color: string) => ({
  display: 'inline-block', width: 10, height: 10, bgcolor: color,
  border: `1px solid ${INK_LOW}`, borderRadius: '2px', flexShrink: 0,
});

/** Source clones have no component instances of their own. Follow the same child-index
 * relationship as the drawing to read and subscribe to the owning template's config. */
export function loadStackTemplateNode(node: Object3D, root: Object3D, template: Object3D): Object3D | null {
  const indices: number[] = [];
  for (let n = node; n !== root; n = n.parent!) {
    if (!n.parent) return null;
    indices.unshift(n.parent.children.indexOf(n));
  }
  let result: Object3D | undefined = template;
  for (const index of indices) result = result?.children[index];
  return result ?? null;
}

/** Event-driven projection only: no fields, writes, timers or scene objects. */
export default function LoadStackSummary({ nodePath, node: selectedNode, componentType, data, viewer }: SectionContentProps) {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const node = selectedNode ?? viewer?.registry?.getNode(nodePath) ?? null;
  const editing = getActiveAssetContext()?.viewer === viewer;
  const handle = viewer ? getMUDataDocumentAccess(viewer) : null;
  const mu = !editing && node ? viewer?.transportManager?.mus.find(candidate => {
    if (candidate.isInstanced || candidate.logicalLifecycleEnded) return false;
    for (let n: Object3D | null = node; n; n = n.parent) if (n === candidate.node) return true;
    return false;
  }) : undefined;
  const root = mu && !mu.isInstanced ? mu.node : node;
  const template = mu && !mu.isInstanced && !mu.preplaced ? getMuSource(mu)?.muTemplate ?? root : root;
  const configNode = node && root && template ? loadStackTemplateNode(node, root, template) : node;
  const configPath = configNode ? viewer?.registry?.getPathForNode(configNode) : null;
  const liveConfig = configPath != null ? viewer?.registry?.getByPath<RVLoadStack>(componentType, configPath) ?? null : null;
  const store = handle?.store;
  const id = mu?.id;

  useEffect(() => {
    const offs = [subscribeActiveAsset(refresh)];
    if (store && handle) {
      offs.push(subscribeMUDataChanges(handle, change => { if (change.id === id) refresh(); }));
      offs.push(store.onMembershipChange(refresh));
    }
    if (liveConfig) offs.push(liveConfig.subscribeChanges(() => refresh()));
    if (viewer) {
      offs.push(viewer.on('component-field-changed', event => {
        const changed = viewer.registry?.getNode(event.nodePath);
        if (changed === configNode || changed === template || changed === node) refresh();
      }));
      offs.push(viewer.on('plugins-changed', refresh));
    }
    // Catch a data or config change between render and subscription.
    refresh();
    return () => { for (const off of offs) off(); };
  }, [viewer, node, configNode, template, liveConfig, store, id, handle]);

  if (!node) return null;
  const document = !editing && (handle?.documentsActive ?? handle?.active) && id !== undefined ? store?.get(id, ROOT_PATH) : undefined;
  const startData = document === undefined;
  const templatePath = template ? viewer?.registry?.getPathForNode(template) : null;
  const muData = (templatePath != null ? viewer?.registry?.getByPath<MUDataDocumentConfig>('MUData', templatePath) : null)
    ?? template?.userData.realvirtual?.MUData as MUDataDocumentConfig | undefined;
  if (startData && !muData) return null;
  // Schema defaults/decoding follow the normal inspector path; the temporary projection
  // is never initialized, registered or written to the authored document.
  const config = liveConfig && !editing ? liveConfig : {} as RVLoadStack;
  if (config !== liveConfig) applySchema(config as unknown as Record<string, unknown>, RVLoadStack.schema,
    { ...getSchemaDefaults('LoadStack'), ...data });
  const summary = summarizeLoadStackData(loadStackLayout(config),
    document ?? loadMuDataDocumentConfig({ ...muData, Fields: muData?.Fields ?? [] }).value, loadStackDataPaths(config));
  const colors = new Map(config.Colors.map(entry => [entry.Key, entry.Color]));
  const colorOf = (key: string | undefined) => key === undefined ? config.DefaultColor : colors.get(key) ?? config.DefaultColor;
  const labelOf = (key: string | undefined) => key && colors.has(key) ? key : '(default)';
  return <Box role="region" aria-label="Load" aria-live="polite" sx={{ pb: 1 }}>
    {startData && <InspectorSubheader>Start data</InspectorSubheader>}
    <InspectorRow label="Cartons" labelColor={INK_LOW} fullWidthField>
      <span>{summary.drawn} of {summary.capacity} · {summary.layers} of {summary.totalLayers} layers</span>
    </InspectorRow>
    <Box aria-hidden="true" data-testid="load-capacity-bar" sx={{ display: 'flex', height: 8, mx: 1, my: 0.5,
      border: `1px solid ${DIVIDER}`, borderRadius: 1, overflow: 'hidden', bgcolor: 'background.default' }}>
      {summary.segments.map((article, index) => <Box key={index} sx={{
        width: `${article.count / summary.capacity * 100}%`, bgcolor: colorOf(article.key),
        boxSizing: 'border-box', border: `1px solid ${INK_LOW}`,
      }} />)}
    </Box>
    <InspectorRow label="Articles" labelColor={INK_LOW} fullWidthField>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
        {summary.articles.length === 0 ? <span>None</span> : summary.articles.map((article, index) =>
          <Box key={index} component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
            <Box component="span" aria-hidden="true" sx={swatch(colorOf(article.key))} />
            <span>{labelOf(article.key)} × {article.count}</span>
          </Box>)}
      </Box>
    </InspectorRow>
    {summary.requested > summary.drawn && <Typography sx={{ px: 1, fontSize: FS.label, color: INK_LOW }}>
      {summary.requested} cartons in the data, {summary.drawn} drawn
    </Typography>}
    {summary.noQuantity && <Typography sx={{ px: 1, fontSize: FS.label, color: INK_LOW }}>
      no quantity at {config.CountPath}
    </Typography>}
  </Box>;
}
