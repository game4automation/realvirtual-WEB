// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { getFieldDescriptor } from '../engine/rv-component-registry';
import { RV_ORIG_NAME_KEY } from '../engine/rv-authored-keys';
import { parseSnapName } from '../connect/snap-name-parser';
import { InspectorRow } from './rv-inspector-row';
import { StringListEditor } from './rv-string-list-editor';
import type { FieldRendererProps } from './rv-field-renderer-registry';

/** Standard connection types plus custom types declared by the loaded document. */
export function knownSnapTypes(viewer: Pick<NonNullable<FieldRendererProps['viewer']>, 'currentModelRoot'> | null): string[] {
  const types = new Set(['convroll', 'convchain', 'robotmount', 'robotflange', 'robottcp']);
  viewer?.currentModelRoot?.traverse(node => {
    const original = node.userData?.[RV_ORIG_NAME_KEY];
    const snap = parseSnapName(typeof original === 'string' ? original : node.name);
    if (snap) types.add(snap.typeId);
  });
  return [...types].sort();
}

export function AssetSocketAcceptsRenderer({ value, viewer, onEdit, fieldName }: FieldRendererProps) {
  const effective = value === undefined ? getFieldDescriptor('AssetSocket', 'Accepts')!.default : value;
  return <InspectorRow label={fieldName}>
    <StringListEditor value={effective} options={knownSnapTypes(viewer)}
      onChange={next => onEdit?.(next)} disabled={!onEdit} ariaLabel={fieldName} />
  </InspectorRow>;
}

export default AssetSocketAcceptsRenderer;
