// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { PRIMITIVE_RECIPE_FIELDS, PRIMITIVE_SCHEMA, primitiveDefaults } from '../engine/rv-primitive';
import { parseSnapName } from '../connect/snap-name-parser';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';
import { EnumEditor, NumberEditor, StringEditor } from './rv-field-editors';

/** The surrounding FieldRow owns commit, reset, errors and readonly handling. */
export function PrimitiveFieldEditor({ value, fieldName, data, viewer, onEdit, ruleCheck }: FieldRendererProps) {
  const effective = { ...primitiveDefaults(String(data?.Shape ?? 'Box')), ...data };
  const descriptor = PRIMITIVE_SCHEMA[fieldName];
  const commit = (next: unknown) => onEdit?.(next);
  if (descriptor.type === 'number') {
    const validate = (next: number): string | null => {
      if (!Number.isFinite(next)) return 'Enter a finite number.';
      return ruleCheck?.refusal(next) ?? null;
    };
    return <NumberEditor value={typeof value === 'number' ? value : String(value ?? effective[fieldName])}
      onChange={commit} unit={descriptor.unit} min={descriptor.min} max={descriptor.max} step={descriptor.step} integer={descriptor.integer}
      liveCommit={false} validate={validate} ariaLabel={fieldName} />;
  }
  if (descriptor.type === 'enum') {
    const current = String(value ?? effective[fieldName]);
    const options = Object.keys(descriptor.enumMap ?? {});
    return <><EnumEditor value={current} options={options.includes(current) ? options : [current, ...options]}
      onChange={commit} ariaLabel={fieldName} /></>;
  }
  const suggestions = new Set<string>();
  const root = viewer?.currentModelRoot;
  root?.traverse(node => {
    const snap = parseSnapName(node.name);
    if (snap) suggestions.add(snap.typeId);
  });
  return <StringEditor value={String(value ?? effective[fieldName])} onChange={commit} ariaLabel={fieldName}
    validate={next => !next.trim() || /[\s/\\\[\]:\u0000-\u001f]/.test(next)
      ? 'SnapTypeId must be a non-empty snap type without whitespace or path punctuation' : null}
    suggestions={[...suggestions].sort()} />;
}

export function registerPrimitiveFieldRenderers(): void {
  fieldRendererRegistry.registerDefaults('Primitive', data => primitiveDefaults(String(data.Shape ?? 'Box')));
  for (const fieldName of PRIMITIVE_RECIPE_FIELDS) fieldRendererRegistry.register({
    componentType: 'Primitive', fieldName, component: PrimitiveFieldEditor, layout: 'value',
  });
}
