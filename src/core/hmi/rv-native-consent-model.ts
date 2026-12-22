// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import { nativeGrants } from '../project/rv-native-grants';
import { getActiveAssetContext, getOpenDocumentBase } from '../editor/active-asset-store';

/** Copies only. Opening identity is never inferred from names or document ids. */
export function nativeConsentModel(viewer: RVViewer) {
  const openId = viewer.documentOpenId;
  const state = nativeGrants.inspectOpening(openId);
  const keys = [...new Set([...state.unanswered, ...state.requests.flatMap(r => r.keys)])]
    .filter(key => !state.denied.includes(key) && !nativeGrants.isGranted(openId, key)).sort();
  const definitions = state.definitions.filter(source => keys.includes(source.key));
  const families: { name: string; key: string; runtime: string; code: string }[] = [];
  viewer.currentModelRoot?.traverse(node => {
    const pc = node.userData.realvirtual?.ParametricComponent;
    if (!pc) return;
    const source = definitions.find(d => d.runtime === pc.Runtime && d.code === pc.Code);
    if (source) families.push({ ...source, name: node.name || 'Unnamed component' });
  });
  for (const source of definitions) if (!families.some(f => f.key === source.key)) {
    for (const name of source.names.length ? source.names : ['Loaded component']) families.push({ ...source, name });
  }
  const active = getActiveAssetContext();
  const base = getOpenDocumentBase();
  const label = (active?.viewer === viewer ? active.doc.name : null)
    || (base && 'name' in base ? base.name : null) || viewer.currentModelRoot?.name || 'Model';
  const commandKeys = state.commandKeys.filter(key => keys.includes(key));
  return { openId, keys, families, label,
    fileFamilies: families.filter(family => !commandKeys.includes(family.key)),
    commandFamilies: families.filter(family => commandKeys.includes(family.key)),
    commandKeys, byteKeys: state.byteKeys.filter(key => keys.includes(key)) };
}
