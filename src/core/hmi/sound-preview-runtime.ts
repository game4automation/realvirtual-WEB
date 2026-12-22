// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';
import type { RVSound } from '../engine/rv-sound';
import type { RVWebSoundEvent } from '../engine/rv-web-sound-event';
import type { SoundSystemPlugin } from '../../plugins/sound-system-plugin';
import type { SoundPreviewArgs } from './sound-preview-command';

/** Context activation already happened synchronously in the command's gesture. */
export async function previewSound(
  viewer: RVViewer, path: string, type: SoundPreviewArgs['componentType'], node: Object3D | null | undefined,
  original: RVSound | RVWebSoundEvent | undefined, audio: Promise<void>, host: () => SoundSystemPlugin | null,
): Promise<void> {
  const feature = type === 'WebSoundEvent'
    ? viewer.features.ensure('web-sound-event', 'command:sound.preview') : Promise.resolve();
  await Promise.all([audio, feature]);
  const plugin = host();
  if (!plugin || viewer.registry?.getNode(path) !== node) return;
  if (type === 'Sound') {
    const sound = plugin.sounds.find(s => s.node === node);
    if (sound && (!original || original === sound)) plugin.engine?.preview(sound);
  } else {
    const event = plugin.events.find(s => s.node === node);
    if (event && (!original || original === event)) {
      await plugin.engine?.previewEventShot(event, event.node, event.sound, event.volume, event.render);
    }
  }
}
