// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useReducer } from 'react';
import type { ReactNode } from 'react';
import type { Object3D } from 'three';
import { getMuSource } from '../engine/rv-source';
import { getMUDataDocumentAccess } from '../engine/rv-mu-data-doc-access';
import { getActiveAssetContext, subscribeActiveAsset } from '../editor/active-asset-store';
import type { InspectorExtensionProps } from './rv-inspector-section-registry';
import { ComponentSection } from './rv-component-section';
import LoadStackSummary, { loadStackTemplateNode } from './rv-load-stack-summary';

const EMPTY_FIELDS = {};
const EMPTY_OVERRIDES = new Set<string>();
const noEdit = () => {};

/** Source strips all authored extras from clones (rv-runtime-clone.ts). Project
 * their template's LoadStack summaries through the existing extension seam, without
 * stamping components or identities onto runtime visuals. Preplaced MUs and source
 * templates use the same projection, independently of their component sections. */
export default function LoadStackSection({ viewer, node }: InspectorExtensionProps) {
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const store = getMUDataDocumentAccess(viewer)?.store;
  useEffect(() => {
    const offStore = store?.onMembershipChange(refresh);
    const offEditor = subscribeActiveAsset(refresh);
    const offConfig = viewer.on('component-field-changed', refresh);
    return () => { offStore?.(); offEditor(); offConfig(); };
  }, [store, viewer]);
  const editing = getActiveAssetContext()?.viewer === viewer;
  const mu = !editing ? viewer.transportManager?.mus.find(candidate => {
    if (candidate.isInstanced || candidate.logicalLifecycleEnded) return false;
    for (let n: Object3D | null = node; n; n = n.parent) if (n === candidate.node) return true;
    return false;
  }) : undefined;
  const root = mu && !mu.isInstanced ? mu.node : node;
  const template = mu && !mu.isInstanced && !mu.preplaced ? getMuSource(mu)?.muTemplate : root;
  if (!template) return null;
  const templatePath = viewer.registry?.getPathForNode(template);
  if (!template.userData.realvirtual?.MUData &&
      !(templatePath != null && viewer.registry?.getByPath('MUData', templatePath)) &&
      !(mu && store?.has(mu.id, []))) return null;
  const summaries: ReactNode[] = [];
  template.traverse(configNode => {
    const counterpart = loadStackTemplateNode(configNode, template, root);
    if (!counterpart) return;
    for (const [type, data] of Object.entries(configNode.userData.realvirtual ?? {})) {
      if (!/^LoadStack(?:_\d+)?$/.test(type)) continue;
      summaries.push(<LoadStackSummary key={`${configNode.uuid}:${type}`} nodePath="" node={counterpart}
        componentType={type} data={data as Record<string, unknown>} viewer={viewer} readOnly />);
    }
  });
  if (!summaries.length) return null;
  const nodePath = mu ? `runtime-mu:${mu.id}` : viewer.registry?.getPathForNode(root) ?? root.uuid;
  return <ComponentSection key={nodePath} nodePath={nodePath} componentType="Load" data={EMPTY_FIELDS}
    extraContent={<>{summaries}</>} overriddenFields={EMPTY_OVERRIDES} consumedOnly={false}
    readOnlyLive viewer={viewer} signalStore={null} onFieldEdit={noEdit}
    onFieldReset={noEdit} onResetComponent={noEdit} />;
}
