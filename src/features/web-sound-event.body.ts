// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import type { SoundSystemPlugin } from '../plugins/sound-system-plugin';
import { createWebSoundEventRuntime, wireWebSoundEvent } from './web-sound-event-runtime';

export function activate(viewer: RVViewer): void {
  viewer.getPlugin<SoundSystemPlugin>('sound-system')
    ?.registerWebSoundEventWiring(wireWebSoundEvent, createWebSoundEventRuntime);
}
