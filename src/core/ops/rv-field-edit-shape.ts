// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Runtime undo capture only: component presence and JSON key order are authored state. */
import type { RVViewer } from '../rv-viewer';

interface FieldEdit { id: string; nodePath: string; componentType: string; fieldName: string }
interface FieldShape { components: string[]; fields?: string[] }
const shapes = new WeakMap<object, Map<string, FieldShape>>();

export function captureFieldEditShape(viewer: RVViewer, op: FieldEdit): void {
  const rv = viewer.registry?.getNode(op.nodePath)?.userData.realvirtual;
  if (!rv) return;
  let history = shapes.get(viewer);
  if (!history) { history = new Map(); shapes.set(viewer, history); }
  history.set(op.id, { components: Object.keys(rv),
    ...(Object.hasOwn(rv, op.componentType) ? { fields: Object.keys(rv[op.componentType]) } : {}) });
}

function inOrder(record: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries([...new Set([...keys, ...Object.keys(record)])]
    .filter(key => Object.hasOwn(record, key)).map(key => [key, record[key]]));
}

export function restoreFieldEditShape(viewer: RVViewer, op: FieldEdit): void {
  const node = viewer.registry?.getNode(op.nodePath), before = shapes.get(viewer)?.get(op.id);
  if (!node || !before) return;
  const rv = node.userData.realvirtual ?? {};
  if (before.fields) rv[op.componentType] = inOrder(rv[op.componentType] ?? {}, before.fields);
  else if (rv[op.componentType] && !Object.keys(rv[op.componentType]).length) delete rv[op.componentType];
  node.userData.realvirtual = inOrder(rv, before.components);
}
