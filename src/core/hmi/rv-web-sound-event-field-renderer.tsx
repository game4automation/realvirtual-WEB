// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { FieldRendererProps } from './rv-field-renderer-registry';
import { InspectorRow } from './rv-inspector-row';
import { EnumEditor, NumberEditor } from './rv-field-editors';
import { loadSchemaFromSpec } from '../engine/rv-component-registry';
import { Box, Button, Typography } from '@mui/material';
import { InspectorActionRow, inspectorActionButtonSx } from './rv-inspector-blocks';
import { commandRegistry } from './rv-command-registry';
import { SOUND_PREVIEW_COMMAND, type SoundPreviewArgs } from './sound-preview-command';
import { FS, INK_LOW } from './shared-sx';
import { NodeRegistry } from '../engine/rv-node-registry';
import {
  SOUND_VARIANTS_OF_KIND, autoVariantOf, effectiveKindOf,
  RVSound, type SoundKind, type SoundVariant,
} from '../engine/rv-sound';
import { SOUND_SYSTEM_PLUGIN_ID, type SoundSystemPlugin } from '../../plugins/sound-system-plugin';
import type { Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';


/**
 * The live Sound instance at a node path of THIS viewer, or null. Only the viewer's own
 * SoundSystem is searched (two viewers may show the same paths), and paths are compared
 * through the viewer's registry — the authoritative path, also for placed content.
 */
export function findSoundAt(viewer: RVViewer | null, nodePath: string): RVSound | null {
  const plugin = typeof viewer?.getPlugin === 'function'
    ? viewer.getPlugin<SoundSystemPlugin>(SOUND_SYSTEM_PLUGIN_ID) : undefined;
  if (!viewer || !plugin) return null;
  const registry = viewer.registry as { getPathForNode?(node: Object3D): string | null } | null | undefined;
  for (const s of plugin.sounds) {
    const path = registry?.getPathForNode?.(s.node) ?? NodeRegistry.computeNodePath(s.node);
    if (path === nodePath) return s;
  }
  return null;
}

/** Variant options offered for an authored kind on a node (with/without Drive_Cylinder). */
export function variantOptionsFor(kind: SoundKind, hasCylinder: boolean): SoundVariant[] {
  const eff = effectiveKindOf(kind, hasCylinder);
  return ['Auto', ...SOUND_VARIANTS_OF_KIND[eff]];
}

/** "Auto → Medium" hint for an authored kind. */
export function autoHintFor(kind: SoundKind, hasCylinder: boolean): string {
  const eff = effectiveKindOf(kind, hasCylinder);
  return eff === 'Hydraulic' ? 'Auto → Hydraulic' : `Auto → ${autoVariantOf(eff)}`;
}

export function SoundPreviewButton({ viewer, nodePath, componentType }: {
  viewer: RVViewer | null; nodePath: string; componentType: SoundPreviewArgs['componentType'];
}) {
  const args: SoundPreviewArgs = { path: nodePath, componentType };
  const enabled = viewer ? commandRegistry.enabled(SOUND_PREVIEW_COMMAND, args, viewer)
    : { reason: 'Sound system is unavailable' };
  return (
    <InspectorActionRow data-testid="rv-sound-preview">
      <Button
        size="small"
        variant="outlined"
        disabled={enabled !== true}
        title={enabled === true ? 'Play this sound once, even when sound is off' : enabled.reason}
        onClick={() => {
          // Dispatch in the click stack: the eager command unlocks the AudioContext.
          if (viewer) void commandRegistry.execute(SOUND_PREVIEW_COMMAND, args, { viewer, origin: 'ui' });
        }}
        sx={inspectorActionButtonSx}
      >
        Preview
      </Button>
    </InspectorActionRow>
  );
}

/** `Sound.Variant` — filtered choice, Auto hint and Preview. */
export function SoundVariantRenderer({ value, nodePath, viewer, onEdit }: FieldRendererProps) {
  const sound = findSoundAt(viewer, nodePath);
  const kind: SoundKind = sound?.Kind ?? 'Auto';
  const hasCylinder = !!sound?.cylinder;
  const options = variantOptionsFor(kind, hasCylinder);
  const current = typeof value === 'string' ? value : 'Auto';
  // A stored value the kind does not offer stays visible (it plays as Auto and is in Problems).
  const shown = options.includes(current as SoundVariant) ? options : [current, ...options];
  return (
    <Box data-testid="rv-sound-variant">
      <InspectorRow label="Type" labelTitle="Type of the sound: motor size or end-stop style">
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, width: '100%' }}>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <EnumEditor value={current} options={shown} onChange={(v) => onEdit?.(v)} ariaLabel="Sound type" />
          </Box>
          {current === 'Auto' && (
            <Typography component="span" data-testid="rv-sound-auto-hint" sx={{ fontSize: FS.micro, color: INK_LOW, whiteSpace: 'nowrap' }}>
              {autoHintFor(kind, hasCylinder)}
            </Typography>
          )}
        </Box>
      </InspectorRow>
      <SoundPreviewButton viewer={viewer} nodePath={nodePath} componentType="Sound" />
    </Box>
  );
}



const eventSchema = loadSchemaFromSpec('WebSoundEvent');

const eventLabels: Record<string, string> = { Edge: 'Edge', Sound: 'Sound', Render: 'Render' };
const eventTooltips: Record<string, string> = {
  Edge: 'Signal edge that triggers the sound',
  Sound: 'One-shot sound played at this component',
  Render: 'Auto uses a recorded clip when available; Custom always uses its embedded clip',
};

/** Schema-defined event choices; preview does not depend on the global sound switch. */
/** Binary payloads are replaced by the import command, never edited as text. */
function ClipSummary({ value }: { value: unknown }) {
  const format = typeof value === 'string' && /^data:audio\/([a-z-]+);base64,/i.exec(value);
  return (
    <InspectorRow label="Clip" labelTitle="Use editor.importSoundClip to embed an MP3, Ogg or WAV file">
      <span>{format ? 'Embedded ' + format[1].toUpperCase() : value ? 'Invalid clip' : 'No clip'}</span>
    </InspectorRow>
  );
}

export function WebSoundEventEnumRenderer({ value, fieldName, nodePath, viewer, onEdit, data }: FieldRendererProps) {
  const field = eventSchema[fieldName];
  const options = Object.keys(field.enumMap!);
  const current = typeof value === 'string' && options.includes(value) ? value : String(field.default);
  return (
    <>
      <InspectorRow label={eventLabels[fieldName]} labelTitle={eventTooltips[fieldName]}>
        <EnumEditor value={current} options={options} onChange={(v) => onEdit?.(v)} ariaLabel={eventLabels[fieldName]} />
      </InspectorRow>
      {fieldName === 'Sound' && current === 'Custom' && <ClipSummary value={data?.Clip} />}
      {fieldName === 'Sound' && <SoundPreviewButton viewer={viewer} nodePath={nodePath} componentType="WebSoundEvent" />}
    </>
  );
}

/** Simulation-time interval in seconds, bounded before entering the edit path. */
export function WebSoundEventMinIntervalRenderer({ value, onEdit }: FieldRendererProps) {
  const field = eventSchema.MinInterval;
  const current = typeof value === 'number' && Number.isFinite(value)
    ? Math.max(field.min!, value) : field.default as number;
  return (
    <InspectorRow label="Min interval" labelTitle="Minimum time between signal-triggered sounds, in simulation seconds">
      <NumberEditor value={current} onChange={(v) => onEdit?.(Math.max(field.min!, v))}
        min={field.min} unit={field.unit} step={0.01} ariaLabel="Min interval" />
    </InspectorRow>
  );
}

