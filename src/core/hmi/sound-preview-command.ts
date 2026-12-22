// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, type CommandImpl, type CommandRegistry } from './rv-command-registry';

export const SOUND_PREVIEW_COMMAND = 'sound.preview';
export interface SoundPreviewArgs { path: string; componentType: 'Sound' | 'WebSoundEvent' }

/** Narrow runtime seam: no audio or feature-body import on the eager command path. */
interface SoundPreviewHost {
  previewFromGesture(path: string, componentType: SoundPreviewArgs['componentType']): Promise<void>;
}

const preview: CommandImpl<SoundPreviewArgs, void> = {
  enabled: ({ viewer }, args) => {
    if (typeof args?.path !== 'string' || !args.path.trim()) return { reason: 'path must be a non-empty string' };
    if (args.componentType !== 'Sound' && args.componentType !== 'WebSoundEvent') {
      return { reason: 'componentType must be Sound or WebSoundEvent' };
    }
    if (!viewer.getPlugin<SoundPreviewHost & { id: string }>('sound-system')) return { reason: 'Sound system is unavailable' };
    const node = viewer.registry?.getNode(args.path);
    if (!node?.userData.realvirtual?.[args.componentType]) {
      return { reason: `No ${args.componentType} component at "${args.path}"` };
    }
    return true;
  },
  run: ({ viewer }, args) => viewer.getPlugin<SoundPreviewHost & { id: string }>('sound-system')!
    .previewFromGesture(args.path, args.componentType),
};

export function ensureSoundPreviewCommandRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registry.get(SOUND_PREVIEW_COMMAND)) return;
  registry.register({
    id: SOUND_PREVIEW_COMMAND, label: 'Preview sound', scope: 'none', available: true,
    unavailableReason: 'Sound system is unavailable', readOnly: false, macro: false,
    toolClass: 'sim', argsSchema: { path: 'string', componentType: 'string' },
    eagerImpl: preview, impl: () => Promise.resolve(preview),
  });
}
