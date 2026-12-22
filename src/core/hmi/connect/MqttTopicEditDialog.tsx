// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useState, useCallback, useEffect, useMemo } from 'react';
import { Typography, Button, TextField, DialogTitle, DialogContent, DialogActions, MenuItem, Select, FormControl, InputLabel, FormControlLabel, Checkbox } from '@mui/material';
import { RvDialog } from '../RvDialog';
import { updateMqttTopic, SPARKPLUG_IDS_LOCKED_HINT } from '../connect-signal-ops';
import {
  addSparkplugGroup, updateSparkplugContainer, sparkplugTopicFilter, sparkplugSettingsError,
  SPARKPLUG_REBIRTH_INTERVAL_DEFAULT_SEC, SPARKPLUG_REBIRTH_INTERVAL_MIN_SEC, SPARKPLUG_REBIRTH_INTERVAL_MAX_SEC,
} from '../connect-sparkplug';
import type { ConnectMqttTopic, MqttTopicMode, MqttEncoding, MqttSparkplugSettings } from '../connect-types';
import { ISA_RED } from '../isa-colors';
import { FS, INK_MID, MONO } from '../shared-sx';
import { parseDecimal } from '../rv-number-format';
import { isReleased } from '../../rv-release-gate';
import { useConfigEditHold } from './connect-panel-hooks';


// ── MQTT Topic Settings Dialog (plan-457, Sparkplug B: plan-2595) ──────────

const MQTT_TOPIC_MODES: MqttTopicMode[] = ['Single', 'ProcessImage', 'Json'];
export const MQTT_ENCODINGS: MqttEncoding[] = ['Auto', 'Utf8', 'WString'];

/**
 * Sparkplug release gate, retained for consumers of the former topic-mode API.
 * New Sparkplug interfaces are offered by AddInterfaceDialog behind the same gate.
 */
export function isSparkplugModeReleased(): boolean {
  return isReleased('connect.mqttSparkplugB');
}

/** Label of a mode in the Mode list. */
function modeLabel(m: MqttTopicMode): string {
  return m === 'SparkplugB' ? 'Sparkplug B' : m;
}

/**
 * Transport settings of ONE MQTT topic: payload mode, and — for the Json mode
 * only — the payload encoding and the cyclic publish interval; for the Sparkplug B
 * mode the group / edge node and the rebirth permission (plan-2595).
 *
 * Encoding and interval are Json-only on the gateway too, so showing them for a
 * Single or ProcessImage topic would offer a setting that does nothing. The
 * signals of the topic are never touched here.
 *
 * `createSparkplug` opens the dialog without a topic as "Add Sparkplug B group": it
 * creates a new, empty Sparkplug B container on the interface (R1-8).
 */
export function MqttTopicEditDialog({
  open,
  interfaceId,
  topic,
  createSparkplug = false,
  onClose,
}: {
  open: boolean;
  interfaceId: string;
  topic: ConnectMqttTopic | null;
  /** Create a new Sparkplug B container instead of editing `topic`. */
  createSparkplug?: boolean;
  onClose: () => void;
}) {
  useConfigEditHold(open);
  const initialMode: MqttTopicMode = createSparkplug ? 'SparkplugB' : (topic?.mode ?? 'Single');
  const [mode, setMode] = useState<MqttTopicMode>(initialMode);
  const [encoding, setEncoding] = useState<MqttEncoding>(topic?.encoding ?? 'Auto');
  const [interval, setInterval] = useState<string>(String(topic?.publishIntervalMs ?? 100));
  const [groupId, setGroupId] = useState<string>(topic?.sparkplug?.groupId ?? '');
  const [edgeNodeId, setEdgeNodeId] = useState<string>(topic?.sparkplug?.edgeNodeId ?? '');
  const [allowRebirth, setAllowRebirth] = useState<boolean>(topic?.sparkplug?.allowRebirth ?? false);
  const [rebirthInterval, setRebirthInterval] = useState<string>(
    String(topic?.sparkplug?.rebirthMinIntervalSec ?? SPARKPLUG_REBIRTH_INTERVAL_DEFAULT_SEC));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const topicName = topic?.topic ?? '';
  useEffect(() => {
    if (!open) return;
    if (!topic && !createSparkplug) return;
    setMode(createSparkplug ? 'SparkplugB' : (topic?.mode ?? 'Single'));
    setEncoding(topic?.encoding ?? 'Auto');
    setInterval(String(topic?.publishIntervalMs ?? 100));
    setGroupId(topic?.sparkplug?.groupId ?? '');
    setEdgeNodeId(topic?.sparkplug?.edgeNodeId ?? '');
    setAllowRebirth(topic?.sparkplug?.allowRebirth ?? false);
    setRebirthInterval(String(topic?.sparkplug?.rebirthMinIntervalSec ?? SPARKPLUG_REBIRTH_INTERVAL_DEFAULT_SEC));
    setError(null);
  }, [open, topicName, createSparkplug]); // eslint-disable-line react-hooks/exhaustive-deps

  const isJson = mode === 'Json';
  const isSparkplug = mode === 'SparkplugB';
  // plan-2595 review P1: the bound signals' addresses carry group / edge node — those two ids of a
  // Sparkplug container with bound signals stay fixed (connect-signal-ops refuses the change too).
  const idsLocked = !createSparkplug && topic?.mode === 'SparkplugB' && (topic.signals?.length ?? 0) > 0;
  // Standard MQTT never offers Sparkplug. An existing container keeps showing its own mode.
  const modes: MqttTopicMode[] = topic?.mode === 'SparkplugB'
    ? [...MQTT_TOPIC_MODES, 'SparkplugB']
    : MQTT_TOPIC_MODES;

  const parsedRebirth = parseDecimal(rebirthInterval);
  const sparkplugSettings = useMemo<MqttSparkplugSettings>(() => ({
    groupId: groupId.trim(),
    edgeNodeId: edgeNodeId.trim(),
    allowRebirth,
    rebirthMinIntervalSec: parsedRebirth ?? Number.NaN,
  }), [groupId, edgeNodeId, allowRebirth, parsedRebirth]);
  const derivedFilter = sparkplugTopicFilter(sparkplugSettings);
  // Live hints only for a typed id that can never be valid; an empty Group ID is reported on save.
  const groupInvalid = isSparkplug && /[/+#]/.test(sparkplugSettings.groupId);
  const edgeInvalid = isSparkplug && /[/+#]/.test(sparkplugSettings.edgeNodeId);
  const rebirthInvalid = isSparkplug && (parsedRebirth === null || !Number.isInteger(parsedRebirth)
    || parsedRebirth < SPARKPLUG_REBIRTH_INTERVAL_MIN_SEC || parsedRebirth > SPARKPLUG_REBIRTH_INTERVAL_MAX_SEC);

  const handleSave = useCallback(async () => {
    if (!topic && !createSparkplug) return;
    setError(null);
    if (isSparkplug) {
      const invalid = sparkplugSettingsError(sparkplugSettings);
      if (invalid) { setError(invalid); return; }
    }
    setSaving(true);
    try {
      if (createSparkplug) {
        await addSparkplugGroup(interfaceId, sparkplugSettings);
      } else if (topic && isSparkplug) {
        // plan-2595 review P2: container.replace WITH the current topic — CONNECT checks collisions
        // (`topic-exists`, `sparkplug-overlap`), which an interface.patch would skip.
        await updateSparkplugContainer(interfaceId, topic.topic, sparkplugSettings);
      } else if (topic) {
        const parsedInterval = Number.parseInt(interval, 10);
        await updateMqttTopic(interfaceId, topic.topic, {
          mode,
          // Json-only fields are sent ONLY in Json mode, so switching a topic back
          // to Single does not leave a meaningless encoding in the config.
          ...(isJson
            ? {
              encoding,
              publishIntervalMs: Number.isFinite(parsedInterval) ? parsedInterval : 100,
            }
            : {}),
        });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Saving the topic settings failed.');
    }
    setSaving(false);
  }, [topic, createSparkplug, interfaceId, mode, encoding, interval, isJson, isSparkplug, sparkplugSettings, onClose]);

  if (!topic && !createSparkplug) return null;

  return (
    <RvDialog open={open} onClose={onClose} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ fontSize: FS.title }}>
        {createSparkplug ? 'Add Sparkplug B group' : `Topic settings — ${topic?.topic ?? ''}`}
      </DialogTitle>
      <DialogContent>
        {!createSparkplug && (
          <FormControl fullWidth size="small" sx={{ mt: 1, mb: 1.5 }}>
            <InputLabel id="topic-mode-label">Mode</InputLabel>
            <Select
              labelId="topic-mode-label"
              value={mode}
              label="Mode"
              disabled={idsLocked}
              onChange={(e) => setMode(e.target.value as MqttTopicMode)}
            >
              {modes.map(m => <MenuItem key={m} value={m}>{modeLabel(m)}</MenuItem>)}
            </Select>
          </FormControl>
        )}

        {idsLocked && (
          <Typography sx={{ fontSize: FS.label, color: INK_MID, mb: 1 }}>
            Remove bound Sparkplug signals before changing mode.
          </Typography>
        )}

        {isJson && (
          <>
            <FormControl fullWidth size="small" sx={{ mb: 1.5 }}>
              <InputLabel id="topic-encoding-label">Encoding</InputLabel>
              <Select
                labelId="topic-encoding-label"
                value={encoding}
                label="Encoding"
                onChange={(e) => setEncoding(e.target.value as MqttEncoding)}
              >
                {MQTT_ENCODINGS.map(enc => <MenuItem key={enc} value={enc}>{enc}</MenuItem>)}
              </Select>
            </FormControl>
            <TextField
              fullWidth
              size="small"
              type="number"
              label="Publish interval (ms)"
              value={interval}
              onChange={(e) => setInterval(e.target.value)}
              helperText="Cyclic publish of all PLC-input signals of this topic."
            />
          </>
        )}

        {isSparkplug && (
          <>
            <TextField
              fullWidth
              size="small"
              required
              autoFocus={createSparkplug}
              label="Group ID"
              value={groupId}
              onChange={(e) => setGroupId(e.target.value)}
              disabled={idsLocked}
              error={groupInvalid}
              helperText={idsLocked ? SPARKPLUG_IDS_LOCKED_HINT
                : groupInvalid ? "Must not contain '/', '+' or '#'." : 'Sparkplug group of the edge nodes to read.'}
              sx={{ mt: createSparkplug ? 1 : 0, mb: 1.5 }}
            />
            <TextField
              fullWidth
              size="small"
              label="Edge Node ID"
              value={edgeNodeId}
              onChange={(e) => setEdgeNodeId(e.target.value)}
              disabled={idsLocked}
              error={edgeInvalid}
              helperText={idsLocked ? SPARKPLUG_IDS_LOCKED_HINT
                : edgeInvalid ? "Must not contain '/', '+' or '#'." : 'Empty = every edge node of the group.'}
              sx={{ mb: 1 }}
            />
            <FormControlLabel
              control={<Checkbox size="small" checked={allowRebirth} onChange={(e) => setAllowRebirth(e.target.checked)} />}
              label={<Typography sx={{ fontSize: FS.body }}>Allow rebirth</Typography>}
            />
            <Typography sx={{ fontSize: FS.label, color: INK_MID, mb: 1.5 }}>
              Lets CONNECT send a Rebirth command (NCMD) to the edge node when its metric list is unknown
              or a message was missed. Off: CONNECT only listens.
            </Typography>
            <TextField
              fullWidth
              size="small"
              label="Rebirth interval (s)"
              value={rebirthInterval}
              onChange={(e) => setRebirthInterval(e.target.value)}
              error={rebirthInvalid}
              inputProps={{ inputMode: 'numeric' }}
              helperText={`At most one rebirth per edge node within this time (${SPARKPLUG_REBIRTH_INTERVAL_MIN_SEC}–${SPARKPLUG_REBIRTH_INTERVAL_MAX_SEC} s).`}
              sx={{ mb: 1.5 }}
            />
            <Typography sx={{ fontSize: FS.label, color: INK_MID }}>Topic (derived)</Typography>
            <Typography data-testid="sparkplug-topic-filter" sx={{ fontSize: FS.label, fontFamily: MONO, overflowWrap: 'anywhere' }}>
              {derivedFilter ?? 'Enter a Group ID.'}
            </Typography>
            <Typography sx={{ fontSize: FS.label, color: INK_MID, mt: 1 }}>
              Read-only: metrics arrive as PLC outputs. Use Browse to discover them from the BIRTH messages.
            </Typography>
          </>
        )}

        {error && (
          <Typography role="alert" sx={{ fontSize: FS.label, color: ISA_RED, mt: 1 }}>{error}</Typography>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} sx={{ textTransform: 'none' }}>Cancel</Button>
        <Button variant="contained" onClick={handleSave} disabled={saving} sx={{ textTransform: 'none' }}>
          {saving ? 'Saving…' : createSparkplug ? 'Add' : 'Save'}
        </Button>
      </DialogActions>
    </RvDialog>
  );
}
