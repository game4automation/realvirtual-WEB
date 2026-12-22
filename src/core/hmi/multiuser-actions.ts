// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { MultiuserPluginAPI } from '../types/plugin-types';
import type { MultiuserLanShare } from '../../plugins/multiuser-plugin';
import { saveMultiuserSettings, type MultiuserSettings } from './multiuser-settings-store';
import { needsTermsForAction, requireTermsForAction } from './usage-gate';

/** One explicit join transaction for the panel and Settings (multiuser v2: joins as follower). */
export async function joinMultiuserSession(
  plugin: MultiuserPluginAPI, settings: MultiuserSettings, sessionCode = settings.joinCode,
): Promise<boolean> {
  if (needsTermsForAction() && !await requireTermsForAction('Join multiuser session')) return false;
  saveMultiuserSettings(settings);
  plugin.joinSession(settings.relayUrl, settings.displayName, undefined, settings.role, sessionCode || undefined);
  return true;
}

/** Start a session with this tab as leader (plan-789). */
export async function hostMultiuserSession(
  plugin: MultiuserPluginAPI, settings: MultiuserSettings, transport: 'same-machine' | 'connect',
  relayUrl = settings.relayUrl, lan?: MultiuserLanShare,
): Promise<boolean> {
  if (needsTermsForAction() && !await requireTermsForAction('Start multiuser session')) return false;
  saveMultiuserSettings(settings);
  plugin.hostSession(settings.displayName, transport, relayUrl, lan);
  return true;
}

export async function copyMultiuserShareLink(url: string): Promise<boolean> {
  if (needsTermsForAction() && !await requireTermsForAction('Share multiuser session')) return false;
  await navigator.clipboard.writeText(url);
  return true;
}
