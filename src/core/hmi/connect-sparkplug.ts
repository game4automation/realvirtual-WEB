// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * MQTT Sparkplug B containers in the CONNECT panel (plan-2595, release gate `connect.mqttSparkplugB`).
 *
 * A Sparkplug B container is CONNECT configuration (contract-signals rule 3): an MQTT topic entry in
 * mode `SparkplugB` whose topic is the filter CONNECT derives from its group / edge node. Its signals
 * are read-only PLC outputs (rule 1) and come from discovery over the BIRTH messages. Imported only
 * by the topic dialog, which loads with the lazy CONNECT panel — nothing here is on the startup path.
 */

import type { ConnectInterface, ConnectMqttTopic, MqttSparkplugSettings, SparkplugRebirthRequest, SparkplugRebirthResult } from './connect-types';
import { _store } from './connect-state';
import { applyConnectConfigOps } from './connect-config-ops';
import { sparkplugIdsChangeRefusal } from './connect-signal-ops';
import { _fetchJson } from './connect-rest';

/** Existing containers keep their own policy; interface defaults apply only to new ones. */
export function sparkplugAllowsRebirth(iface: ConnectInterface, group: string, edge: string): boolean {
  const container = iface.topics?.find(t => t.mode === 'SparkplugB' && t.sparkplug?.groupId === group
    && (!t.sparkplug.edgeNodeId || t.sparkplug.edgeNodeId === edge));
  return container ? container.sparkplug?.allowRebirth === true : iface.mqtt?.sparkplugDefaults?.allowRebirth === true;
}

/** CONNECT runtime action: the worker receives its own BIRTH after Add (D10). */
export async function requestSparkplugRebirth(interfaceId: string, rebirth: SparkplugRebirthRequest[]): Promise<SparkplugRebirthResult[]> {
  const result = await _fetchJson<{ rebirth: SparkplugRebirthResult[] }>(`/discover/${encodeURIComponent(interfaceId)}/sparkplug-rebirth`, {
    method: 'POST', body: JSON.stringify({ rebirth }),
  });
  return result.rebirth;
}

/** Sparkplug B namespace of every topic (CONNECT `MqttSparkplugSettings.Namespace`). */
const SPARKPLUG_NAMESPACE = 'spBv1.0';
/** Bounds of `rebirthMinIntervalSec` (CONNECT `MqttSparkplugSettings.Min/MaxRebirthIntervalSec`). */
export const SPARKPLUG_REBIRTH_INTERVAL_MIN_SEC = 5;
export const SPARKPLUG_REBIRTH_INTERVAL_MAX_SEC = 3600;
/** Default of `rebirthMinIntervalSec` (CONNECT default). */
export const SPARKPLUG_REBIRTH_INTERVAL_DEFAULT_SEC = 30;

/** A Sparkplug id is one topic level: no `/ + #`, not blank when required (CONNECT `IsValidId`). */
function isValidSparkplugId(id: string | undefined, required: boolean): boolean {
  if (!id) return !required;
  if (id.trim() === '') return false;
  return !/[/+#]/.test(id);
}

/**
 * The subscription filter of a Sparkplug B container, `spBv1.0/<GroupId>/+/<EdgeNodeId|+>/#` —
 * exactly what CONNECT derives (`MqttSparkplugSettings.TopicFilter`). Null when the ids are invalid.
 */
export function sparkplugTopicFilter(settings: Pick<MqttSparkplugSettings, 'groupId' | 'edgeNodeId'> | undefined | null): string | null {
  if (!settings || !isValidSparkplugId(settings.groupId, true) || !isValidSparkplugId(settings.edgeNodeId, false)) return null;
  return `${SPARKPLUG_NAMESPACE}/${settings.groupId}/+/${settings.edgeNodeId ? settings.edgeNodeId : '+'}/#`;
}

/**
 * Client-side check of the Sparkplug settings, with the rules and the codes CONNECT reports
 * (`sparkplug-group-required`, `sparkplug-invalid-edge-node`, `sparkplug-rebirth-interval`).
 * Null = valid. CONNECT validates again; this only keeps an obviously wrong form from being sent.
 */
export function sparkplugSettingsError(settings: MqttSparkplugSettings): string | null {
  if (!isValidSparkplugId(settings.groupId, true)) {
    return "sparkplug-group-required: Group ID is required and must not contain '/', '+' or '#'.";
  }
  if (!isValidSparkplugId(settings.edgeNodeId, false)) {
    return "sparkplug-invalid-edge-node: Edge Node ID must not contain '/', '+' or '#'.";
  }
  const sec = settings.rebirthMinIntervalSec;
  if (!Number.isInteger(sec) || sec < SPARKPLUG_REBIRTH_INTERVAL_MIN_SEC || sec > SPARKPLUG_REBIRTH_INTERVAL_MAX_SEC) {
    return `sparkplug-rebirth-interval: Rebirth interval must be a whole number between ${SPARKPLUG_REBIRTH_INTERVAL_MIN_SEC} and ${SPARKPLUG_REBIRTH_INTERVAL_MAX_SEC} s.`;
  }
  return null;
}

/**
 * "Add Sparkplug B group…" (plan-2595 R1-8): create a new, empty, read-only Sparkplug B container on
 * an MQTT interface through ONE `/config/ops` `container.replace` without `topic` (= create). Its
 * signals come later from discovery (BIRTH) and are bound into it. Refuses a container whose
 * derived filter already exists — `container.replace` would otherwise replace it and drop its signals.
 */
export async function addSparkplugGroup(interfaceId: string, settings: MqttSparkplugSettings): Promise<void> {
  const invalid = sparkplugSettingsError(settings);
  if (invalid) throw new Error(invalid);
  const existing = _store.getSnapshot().interfaces.find(i => i.id === interfaceId);
  if (!existing) throw new Error(`Unknown interface "${interfaceId}"`);
  if (existing.type !== 'MQTT') throw new Error(`Interface "${interfaceId}" is not an MQTT interface.`);
  const filter = sparkplugTopicFilter(settings)!;
  if ((existing.topics ?? []).some(t => t.topic === filter)) {
    throw new Error(`topic-exists: a Sparkplug B container for '${filter}' already exists on '${interfaceId}'.`);
  }
  const topicConfig: ConnectMqttTopic = {
    topic: filter,
    mode: 'SparkplugB',
    sparkplug: {
      groupId: settings.groupId,
      edgeNodeId: settings.edgeNodeId,
      allowRebirth: settings.allowRebirth,
      rebirthMinIntervalSec: settings.rebirthMinIntervalSec,
    },
    signals: [],
  };
  await applyConnectConfigOps([{ op: 'container.replace', interfaceId, topicConfig }]);
}

/**
 * Save the topic dialog of an existing container in the Sparkplug B mode (plan-2595 review P2):
 * ONE `container.replace` WITH the container's current `topic`, so CONNECT replaces exactly that
 * container and runs its collision checks — `topic-exists` when the new derived filter is another
 * container's, `sparkplug-overlap` when it overlaps one (an `interface.patch` would skip both and
 * leave two containers on the same filter). The bound signals travel along unchanged; a group /
 * edge node change of a container that has bound signals is refused before anything is sent (P1).
 */
export async function updateSparkplugContainer(interfaceId: string, topicName: string, settings: MqttSparkplugSettings): Promise<void> {
  const invalid = sparkplugSettingsError(settings);
  if (invalid) throw new Error(invalid);
  const existing = _store.getSnapshot().interfaces.find(i => i.id === interfaceId);
  if (!existing) throw new Error(`Unknown interface "${interfaceId}"`);
  const current = (existing.topics ?? []).find(t => t.topic === topicName);
  if (!current) throw new Error(`topic-not-found: '${topicName}' on '${interfaceId}'`);
  const refusal = sparkplugIdsChangeRefusal(current, settings);
  if (refusal) throw new Error(refusal);
  // Json-only transport fields mean nothing to a Sparkplug container (switch from Json).
  const kept: ConnectMqttTopic = { ...current };
  delete kept.encoding;
  delete kept.publishIntervalMs;
  const topicConfig: ConnectMqttTopic = {
    ...kept,
    topic: sparkplugTopicFilter(settings)!,
    mode: 'SparkplugB',
    sparkplug: {
      groupId: settings.groupId,
      edgeNodeId: settings.edgeNodeId,
      allowRebirth: settings.allowRebirth,
      rebirthMinIntervalSec: settings.rebirthMinIntervalSec,
    },
    signals: current.signals ?? [],
  };
  await applyConnectConfigOps([{ op: 'container.replace', interfaceId, topic: topicName, topicConfig }]);
}
