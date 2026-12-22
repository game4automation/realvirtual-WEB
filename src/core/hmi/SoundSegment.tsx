// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { lazy, Suspense, useSyncExternalStore, type ReactElement } from 'react';
import { useViewer } from '../../hooks/use-viewer';
import { createStore } from './create-store';
import { SOUND_SYSTEM_PLUGIN_ID, type SoundSceneSnapshot, type SoundSystemPlugin } from '../../plugins/sound-system-plugin';

// A model can start with sound and no viewer chrome. Load the popover and
// controls only when there is a sound source and the view cluster is mounted.
const Controls = lazy(() => import('./SoundSegmentControls').then(m => ({ default: m.SoundSegment })));

const empty = createStore<SoundSceneSnapshot>({ count: 0 });

/** The Sound segment, or `[]` while the scene has no Sound component. */
export function useSoundSegment(): ReactElement[] {
  const viewer = useViewer();
  const plugin = (typeof viewer?.getPlugin === 'function'
    ? viewer.getPlugin<SoundSystemPlugin>(SOUND_SYSTEM_PLUGIN_ID) : undefined) ?? null;
  const store = plugin?.sceneStore ?? empty;
  const scene = useSyncExternalStore(store.subscribe, store.getSnapshot);
  if (!plugin || scene.count === 0) return [];
  return [<Suspense key="sound" fallback={null}><Controls plugin={plugin} /></Suspense>];
}
