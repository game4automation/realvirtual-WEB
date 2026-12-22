// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * SimulationTab — Settings → Simulation.
 *
 * Home of user-facing simulation behavior toggles. First entry (plan-276
 * scope change, F10/F16): the opt-in physics switch. When enabled and the
 * loaded model contains no explicit physics zones, the physics plugin
 * synthesizes a WholeScene zone — the toggle alone makes the scene
 * physics-capable. Load-time-only: it takes effect on the next model load.
 *
 * Second entry (F17, Beta): "Full physics — all conveyors". Only effective
 * when the main physics switch is on (strict AND); disabled otherwise. With
 * it, EVERY non-radial conveyor is simulated physically (accumulation via
 * Rapier), regardless of authored per-surface PhysicsMode flags.
 */

import { useEffect, useState, useSyncExternalStore } from 'react';
import { Box, MenuItem, Select, Switch, Typography } from '@mui/material';
import { SettingsSection, FieldRow } from './settings-helpers';
import { BetaChip } from '../BetaChip';
import {
  usePhysicsWholeScene, setPhysicsWholeScene,
  usePhysicsFull, setPhysicsFull,
} from '../visual-settings-store';
import { getDropDetectionSettings, setDropDetectionEnabled, subscribeDropDetectionSettings } from '../../drop-detection-settings-store';
import {
  getSimBackgroundSettings, subscribeSimBackgroundSettings,
} from '../../sim-background-settings-store';
import { commandRegistry } from '../rv-command-registry';
import { getSimRenderingSettings, subscribeSimRenderingSettings } from '../../sim-rendering-settings-store';
import { ensureSimCommandsRegistered } from '../../../plugins/sim-controller/sim-commands';
import { getAppConfig } from '../rv-app-config';
import { useViewer } from '../../../hooks/use-viewer';
import { SimStepControl } from '../rv-scene-settings-field-renderer';
import { simStepRevision, storedSimStepHz, subscribeSimStep } from '../../engine/rv-sim-step';
import {
  isPhysicsEnabledByModel, physicsDiagnostics, subscribePhysicsState, type PhysicsDiagnostics,
} from '../../engine/rv-physics-registry';

/**
 * The diagnostics line's text (plan-276 Phase 6): "N zones / M bodies / X ms step".
 *
 * The body count names its kinematic share — "17 bodies (4 kinematic)" —
 * whenever moving machine parts are in the world (plan-467 F13). The
 * parenthesis is dropped at zero rather than printed as "(0 kinematic)": on a
 * scene without moving colliders that is noise, and its ABSENCE is the answer
 * to "why does the gripper go through the part".
 *
 * Exported as a pure function so the wording can be asserted without mounting
 * the tab.
 */
export function formatPhysicsDiagnostics(diag: PhysicsDiagnostics): string {
  const zones = `${diag.zones} ${diag.zones === 1 ? 'zone' : 'zones'}`;
  const kin = diag.kinematicBodies > 0 ? ` (${diag.kinematicBodies} kinematic)` : '';
  const bodies = `${diag.bodies} ${diag.bodies === 1 ? 'body' : 'bodies'}${kin}`;
  return `${zones} / ${bodies} / ${diag.stepMs.toFixed(1)} ms step`;
}

/**
 * Read-only physics diagnostics line. Rendered only while a physics world is
 * actually built and stepping (`physicsDiagnostics.active` — the private plugin
 * mutates the singleton in place per tick); polled at 2 Hz while the tab is open.
 */
function PhysicsDiagnosticsLine() {
  const [diag, setDiag] = useState(() => ({ ...physicsDiagnostics }));
  useEffect(() => {
    const id = window.setInterval(() => setDiag({ ...physicsDiagnostics }), 500);
    return () => window.clearInterval(id);
  }, []);
  if (!diag.active) return null;
  return (
    <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.4)', mt: 0.5, fontVariantNumeric: 'tabular-nums' }}>
      {formatPhysicsDiagnostics(diag)}
    </Typography>
  );
}

export function SimulationTab() {
  const viewer = useViewer();
  ensureSimCommandsRegistered();
  const dropSettings = useSyncExternalStore(subscribeDropDetectionSettings, getDropDetectionSettings);
  const backgroundSettings = useSyncExternalStore(subscribeSimBackgroundSettings, getSimBackgroundSettings);
  const renderingSettings = useSyncExternalStore(subscribeSimRenderingSettings, getSimRenderingSettings);
  const physicsOn = usePhysicsWholeScene();
  const fullOn = usePhysicsFull();
  // Deployment kill-switch (settings.json simulation.physicsEnabled: false)
  // wins over the user toggle — surface that instead of a dead switch.
  const physicsAllowed = getAppConfig().simulation?.physicsEnabled !== false;
  const physicsActive = physicsOn && physicsAllowed;
  // plan-525 F8: a loaded model with an authored physics zone switches physics
  // on for itself even while the Browser preference is off.
  const enabledByModel = useSyncExternalStore(subscribePhysicsState, isPhysicsEnabledByModel);
  // plan-2330 Phase 3a: the main model's step (a document edit), also for a model
  // whose root has no SceneSettings block yet (Unity exports).
  useSyncExternalStore(subscribeSimStep, simStepRevision, simStepRevision);
  const modelRoot = viewer?.currentModelRoot ?? null;

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
      <SettingsSection id="simulation-background" title="Background">
        <FieldRow label="Keep simulating in background" hint="Runs while the tab is hidden or the window is covered; takes effect immediately">
          <Switch
            size="small"
            inputProps={{ 'aria-label': 'Keep simulating in background' }}
            checked={backgroundSettings.keepSimulatingInBackground}
            onChange={(_, enabled) => { void commandRegistry.execute('sim.backgroundSimulation.set', { enabled }, { origin: 'ui', viewer }); }}
          />
        </FieldRow>
        <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.4)', mt: 0.5 }}>
          Off pauses the simulation whenever the browser stops drawing the page. Browser energy saving
          can still freeze a background tab.
        </Typography>
        <FieldRow label="Rendering" hint="The picture stays still with Off; the simulation keeps running">
          <Select
            size="small"
            inputProps={{ 'aria-label': 'Rendering' }}
            value={renderingSettings.renderingMode}
            onChange={(e) => { void commandRegistry.execute('sim.rendering.set', { mode: e.target.value }, { origin: 'ui', viewer }); }}
          >
            <MenuItem value="full">Full</MenuItem>
            <MenuItem value="reduced">Reduced (5 FPS)</MenuItem>
            <MenuItem value="off">Off</MenuItem>
          </Select>
        </FieldRow>
      </SettingsSection>
      <SettingsSection id="simulation-step" title="Simulation step">
        <SimStepControl viewer={viewer ?? null} value={storedSimStepHz(modelRoot)} label="Step rate (this model)"
          readOnlyReason={modelRoot ? null : 'No model is loaded.'} />
        <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.4)', mt: 0.5 }}>
          Saved with the model. Placed models never change it. Higher rates cost more computing time.
        </Typography>
      </SettingsSection>
      <SettingsSection id="simulation-drop-detection" title="Drop detection">
        <FieldRow label="Unsupported-part detection" hint="Reports parts with no support; takes effect immediately">
          <Switch
            size="small"
            inputProps={{ 'aria-label': 'Unsupported-part detection' }}
            checked={dropSettings.enabled}
            onChange={(_, enabled) => setDropDetectionEnabled(enabled)}
          />
        </FieldRow>
        <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.4)', mt: 0.5 }}>
          On by default for every model. An optional DropDetection component tunes the scene;
          its Enabled=false also disables detection. Existing reports stay until acknowledged or reset.
        </Typography>
      </SettingsSection>
      <SettingsSection id="simulation-physics" title="Physics">
        <FieldRow label="Physics (whole scene)" hint="takes effect on next model load">
          <Switch
            size="small"
            checked={physicsActive}
            disabled={!physicsAllowed}
            onChange={(_, v) => setPhysicsWholeScene(v)}
          />
        </FieldRow>
        <FieldRow
          label={
            <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center' }}>
              Full physics — all conveyors
              <BetaChip />
            </Box>
          }
          hint="Simulates ALL conveyors physically — experimental, takes effect on next model load"
        >
          <Switch
            size="small"
            checked={fullOn && physicsActive}
            disabled={!physicsActive}
            onChange={(_, v) => setPhysicsFull(v)}
          />
        </FieldRow>
        {enabledByModel && (
          <Typography data-testid="physics-enabled-by-model" sx={{ fontSize: 10, color: '#4fc3f7', mt: 0.5 }}>
            Physics enabled by this model (it contains a physics zone)
          </Typography>
        )}
        <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.25)', mt: 0.75 }}>
          {physicsAllowed
            ? 'MUs that run off a conveyor end become free rigid bodies — falling, sliding and stacking. ' +
              'Without explicit physics zones in the model the whole scene is treated as one zone. ' +
              'Full physics (Beta) additionally runs every non-radial conveyor as a physical belt.'
            : 'Physics is disabled deployment-wide (settings.json simulation.physicsEnabled).'}
        </Typography>
        <PhysicsDiagnosticsLine />
      </SettingsSection>
    </Box>
  );
}
