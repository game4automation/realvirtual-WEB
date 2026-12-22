// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-sound-field-renderer.tsx — inspector editors of Sound and WebSoundEvent.
 *
 * - `Variant` (label "Type"): a choice filtered by the EFFECTIVE kind (Drive:
 *   Large / Medium / Small, Cylinder: Hard / Cushioned, Hydraulic: Auto only),
 *   with the Auto result shown greyed next to it ("Auto → Medium"), plus the
 *   "Preview" button (1 s run-up or one stroke; works with sound globally off —
 *   the click creates the audio context).
 * - `Volume`: a 0–100 % slider with a number field, bounded at the input.
 * - `CoastDown`: Auto / Full / Off motor brake choice.
 * `Kind` keeps the generic enum row. The legacy `SoundType` / `Mode` fields have
 * `scope: 'none'` and no row at all.
 *
 * Self-registers with the `fieldRendererRegistry`; imported by `App.tsx`.
 */

import { lazy, Suspense, useEffect, useState } from 'react';
import { Box, Slider } from '@mui/material';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';
import { InspectorRow } from './rv-inspector-row';
import { EnumEditor, NumberEditor } from './rv-field-editors';
import { ensureSoundPreviewCommandRegistered } from './sound-preview-command';
import { SOUND_TYPE, RVSound } from '../engine/rv-sound';

ensureSoundPreviewCommandRegistered();

/** `Sound.Volume` — 0–100 % slider + number field, bounded at the input. */
export function SoundVolumeRenderer({ value, onEdit }: FieldRendererProps) {
  const stored = typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 1;
  const pct = Math.round(stored * 100);
  const [drag, setDrag] = useState(pct);
  useEffect(() => { setDrag(pct); }, [pct]);
  const commit = (p: number): void => {
    const clamped = Math.max(0, Math.min(100, p));
    if (clamped / 100 !== stored) onEdit?.(clamped / 100);
  };
  return (
    <InspectorRow label="Volume" labelTitle="Relative volume of this sound" fullWidthField>
      <Box data-testid="rv-sound-volume" sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
        <Slider
          size="small"
          min={0}
          max={100}
          step={1}
          value={drag}
          onChange={(_e, v) => setDrag(v as number)}
          onChangeCommitted={(_e, v) => commit(v as number)}
          slotProps={{ input: { 'aria-label': 'Sound volume percent' } }}
          sx={{ flex: 1, minWidth: 0, py: 0.5 }}
        />
        <Box sx={{ flex: '0 0 35%' }}>
          <NumberEditor value={pct} onChange={commit} min={0} max={100} step={1} unit="%" ariaLabel="Sound volume" />
        </Box>
      </Box>
    </InspectorRow>
  );
}

/** `Sound.CoastDown` — motor brake policy, with schema-defined choices. */
export function SoundCoastDownRenderer({ value, onEdit }: FieldRendererProps) {
  const options = Object.keys(RVSound.schema.CoastDown.enumMap!);
  const current = typeof value === 'string' && options.includes(value) ? value : 'Auto';
  return (
    <InspectorRow label="Coast down" labelTitle="Auto limits the brake clip to half the move duration (minimum 0.1 s); Full plays the whole clip; Off disables the motor brake sound">
      <EnumEditor value={current} options={options} onChange={(v) => onEdit?.(v)} ariaLabel="Coast down" />
    </InspectorRow>
  );
}

function eventRenderer(name: 'SoundVariantRenderer' | 'WebSoundEventEnumRenderer' | 'WebSoundEventMinIntervalRenderer') {
  const Renderer = lazy(async () => ({ default: (await import('./rv-web-sound-event-field-renderer'))[name] }));
  return (props: FieldRendererProps) => <Suspense fallback={null}><Renderer {...props} /></Suspense>;
}
fieldRendererRegistry.registerVisibility('WebSoundEvent', field => field !== 'Clip');
export const SoundVariantRenderer = eventRenderer('SoundVariantRenderer');
export const WebSoundEventEnumRenderer = eventRenderer('WebSoundEventEnumRenderer');
export const WebSoundEventMinIntervalRenderer = eventRenderer('WebSoundEventMinIntervalRenderer');

fieldRendererRegistry.register({ componentType: SOUND_TYPE, fieldName: 'Variant', component: SoundVariantRenderer });
fieldRendererRegistry.register({ componentType: SOUND_TYPE, fieldName: 'Volume', component: SoundVolumeRenderer });
fieldRendererRegistry.register({ componentType: SOUND_TYPE, fieldName: 'CoastDown', component: SoundCoastDownRenderer });
for (const fieldName of ['Edge', 'Sound', 'Render']) {
  fieldRendererRegistry.register({ componentType: 'WebSoundEvent', fieldName, component: WebSoundEventEnumRenderer });
}
fieldRendererRegistry.register({ componentType: 'WebSoundEvent', fieldName: 'Volume', component: SoundVolumeRenderer });
fieldRendererRegistry.register({ componentType: 'WebSoundEvent', fieldName: 'MinInterval', component: WebSoundEventMinIntervalRenderer });
// Signal uses ComponentSignalSlots in ComponentSection: the schema-declared
// PLCOutputBool slot keeps the standard picker, drop target and binding history.
