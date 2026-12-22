// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { muDataIdOf } from '../engine/rv-mu-data-access';
import { useEffect, useReducer } from 'react';
import type { Object3D } from 'three';
import type { MUDataStore } from '../engine/rv-mu-data';
import type { MUDataJson } from '../engine/rv-mu-data-doc-types';
import { subscribeMUDataChanges } from '../engine/rv-mu-data-doc-access';
import { muDataSummary } from '../engine/rv-mu-data-display';
import type { RVMovingUnit, InstancedMovingUnit } from '../engine/rv-mu';
import { ComponentSection, runtimeRow } from './rv-component-section';
import { FS, INK_LOW, NUMERIC_SX } from './shared-sx';
import { INSPECTOR_DOT_GUTTER, INSPECTOR_ROW_GAP } from './layout-constants';

// The tree is plain list markup: without these it inherits the page font (16 px) and stands out of
// the panel. Label size and colours of the read-only rows around it, starting at their label edge.
const TREE_STYLE = { margin: 0, padding: `2px 8px 4px ${8 + INSPECTOR_DOT_GUTTER + INSPECTOR_ROW_GAP}px`, listStyle: 'none',
  fontSize: FS.label, lineHeight: 1.7, overflowWrap: 'anywhere', ...NUMERIC_SX } as const;
const KEY_STYLE = { color: INK_LOW } as const;

type DisplayMU = RVMovingUnit | InstancedMovingUnit;
const EMPTY_OVERRIDES = new Set<string>();
const noEdit = () => {};
const ROOT_PATH = Object.freeze([]);

function DocumentTree({ value }: { value: MUDataJson }) {
  if (value === null || typeof value !== 'object') return <span>{muDataSummary(value)}</span>;
  return <ul aria-label="MU data document" style={TREE_STYLE}>
    {Object.entries(value).map(([name, child]) => <li key={name}>
      <span style={KEY_STYLE}>{name}</span>{': '}<span>{muDataSummary(child)}</span>
      {child !== null && typeof child === 'object' && <ul style={{ paddingLeft: 12, listStyle: 'none' }}>
        {Object.entries(child).map(([key, item]) => <li key={key}>
          <span style={KEY_STYLE}>{key}</span>{': '}<span>{muDataSummary(item)}</span>
        </li>)}
      </ul>}
    </li>)}
  </ul>;
}

export interface MUDataInspectorSectionProps {
  node: Object3D;
  store: MUDataStore;
  eachMU: (visit: (mu: DisplayMU) => void) => void;
}

/** V1: the existing selection path exposes clone MUs only. Instanced MUs have
 * no individual selectable node and show their data through labels instead.
 * The live document is projected as readouts, never editors.
 */
export function MUDataInspectorSection({ node, store, eachMU }: MUDataInspectorSectionProps) {
  const [, refresh] = useReducer((revision: number) => revision + 1, 0);
  let id: number | null = null;
  eachMU((mu) => {
    if (mu.isInstanced || mu.logicalLifecycleEnded) return;
    for (let ancestor: Object3D | null = node; ancestor; ancestor = ancestor.parent) {
      if (ancestor === mu.node) { id = muDataIdOf(mu); break; }
    }
  });

  useEffect(() => {
    const offValue = subscribeMUDataChanges({ active: true, store }, ({ id: changedId }) => { if (changedId === id) refresh(); });
    const offMembership = store.onMembershipChange(() => refresh());
    // Catch a consume/write between render and effect subscription.
    refresh();
    return () => { offValue(); offMembership(); };
  }, [store, id, node]);

  if (id === null) return null;
  const fields = store.fields(id);
  const document = store.get(id, ROOT_PATH);
  if (document === undefined) return null;
  const data: Record<string, unknown> = Object.create(null);
  // Preserve readouts for declared, unset legacy fields too.
  for (const field of fields) {
    const value = store.get(id, field.Name);
    if (value === undefined) data[field.Name] = runtimeRow('\u2014');
  }

  return <ComponentSection
    nodePath={`runtime-mu:${id}`}
    componentType="MU DATA"
    data={data}
    extraContent={<DocumentTree value={document} />}
    readOnlyLive
    consumedOnly={false}
    overriddenFields={EMPTY_OVERRIDES}
    onFieldEdit={noEdit}
    onFieldReset={noEdit}
    onResetComponent={noEdit}
    viewer={null}
    signalStore={null}
  />;
}
