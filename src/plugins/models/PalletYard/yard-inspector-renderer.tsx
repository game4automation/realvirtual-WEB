// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { FieldRendererProps } from '@rv/core/hmi/rv-field-renderer-registry';
import { SchemaFamilyFields } from '@rv/core/hmi/rv-schema-family-fields';
import { composeYard, SIZE_MAX } from './yard-compose';
import { YARD_FIELDS, yardFieldEntries, yardFieldOf, readYardFields } from './yard-fields';

export default function YardFieldRenderer(props: FieldRendererProps) {
  const data = props.data ?? {};
  const yard = composeYard(readYardFields(data).Size);
  if (props.fieldName.includes('.')) {
    if (yardFieldOf(props.fieldName, yard)) return null;
    const dormant = yardFieldOf(props.fieldName, composeYard(SIZE_MAX))!;
    // Keep invalid dormant data visible, as the standard Inspector does, without
    // offering an edit for a station that does not exist at this size.
    return <SchemaFamilyFields {...props} heading="Stored station value"
      resetHint="This station is absent at the current size. Its stored value has no effect."
      fields={[[props.fieldName, { ...dormant.schema, readonly: true }]]} />;
  }
  const family = YARD_FIELDS[props.fieldName];
  if (!family.family) return <SchemaFamilyFields {...props} heading=""
    fields={[[props.fieldName, family.schema]]}
    resetHint={family.effect === 'rebuild' ? 'Changing this value rebuilds the yard and resets the simulation.'
      : 'Changing this value resets the simulation.'} />;
  const fields = yardFieldEntries(yard)
    .filter(([name]) => name.startsWith(`${props.fieldName}.`)).map(([name, def]) => [name, def.schema] as const);
  return <SchemaFamilyFields {...props} fields={fields} heading={family.heading!}
    resetHint={family.effect === 'reset' ? 'Changing a station resets the simulation.' : undefined} />;
}
