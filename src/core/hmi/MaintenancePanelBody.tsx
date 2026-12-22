// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * MaintenancePanel — Step-by-step maintenance wizard UI.
 *
 * Renders a vertical stepper with ISA-101 color coding, three completion types,
 * progress bar, and navigation. Subscribes to maintenance-mode-changed events
 * via the useMaintenanceMode() hook.
 *
 * States:
 *   idle       — not rendered (MessagePanel shows normal messages)
 *   dialog     — mode selection: flythrough vs step-by-step
 *   flythrough — auto-playing camera tour (read-only stepper)
 *   stepbystep — manual step-by-step guide
 *   completed  — summary screen with pass/fail per step
 *
 * plan-2572 F10: every start / navigation / confirm / exit dispatches the `maintenance.*`
 * command through the registry (commands-mcp 1/2), and every button's enabled state and
 * tooltip come from the same rule an agent gets over MCP (`maintenanceCommandEnabled`).
 * The panel only reads the plugin state; it never calls the plugin to change it.
 *
 * This is the lazy body (ui-surfaces rule 10): `MaintenancePanel.tsx` is the thin
 * entry that `MessagePanel` imports, and it loads this module through `React.lazy`
 * when a guide leaves idle. Nothing on the startup path imports this file.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  Box,
  Typography,
  Button,
  Paper,
  IconButton,
  Checkbox,
  FormControlLabel,
  LinearProgress,
  Tooltip,
} from '@mui/material';
import {
  ArrowBack,
  NavigateBefore,
  NavigateNext,
  Build,
  Warning,
  CheckCircle,
  RadioButtonUnchecked,
  PlayArrow,
  ListAlt,
  Close,
  SettingsInputComponent,
  MenuBook,
  PanTool,
  OilBarrel,
  Visibility,
  Straighten,
  CleaningServices,
  Lock,
} from '@mui/icons-material';
import { useViewer } from '../../hooks/use-viewer';
import { useMaintenanceMode } from '../../hooks/use-maintenance-mode';
import type { MaintenancePluginAPI } from '../types/plugin-types';
import type { RVViewer } from '../rv-viewer';
import { commandRegistry } from './rv-command-registry';
import { useCommandView } from './rv-command-view';
import { ensureMaintenanceCommandsRegistered, MAINTENANCE_BARRIER_HINT } from './maintenance-commands';
import type { MaintenanceDocumentLink, MaintenanceStep } from '../maintenance-parser';
import {
  documentButtonLabel,
  resolveMaintenanceDocument,
  type ResolvedMaintenanceDocument,
} from './maintenance-document-link';
import { togglePdfDocument } from './pdf-viewer-store';
import { ISA_GREEN, ISA_AMBER, ISA_RED } from './isa-colors';
import { FS, INK_MID, LIVE } from './shared-sx';

// ─── ISA-101 Colors ──────────────────────────────────────────────────────

const COLOR_DONE    = ISA_GREEN;
const COLOR_ACTIVE  = ISA_AMBER;
const COLOR_PENDING = 'rgba(255,255,255,0.3)';
const COLOR_WARNING = ISA_RED;

// ─── UI texts (plan-522) ────────────────────────────────────────────────

/** Why Next is disabled on an unconfirmed safety step (the command's refusal text). */
export { MAINTENANCE_BARRIER_HINT };
/** Shown while a live interface is connected — the guide does not move the machine. */
export const MAINTENANCE_LIVE_HINT = 'Live connection — machine is not moved by the guide';

// ─── Step symbols (plan-522 Phase 6) ────────────────────────────────────

/** Material icon of a step symbol key (same keys as the 3D markers). */
const STEP_SYMBOL_ICON: Record<string, typeof Build> = {
  MoveByHand: PanTool,
  Lubricate: OilBarrel,
  TurnScrew: Build,
  Inspect: Visibility,
  Measure: Straighten,
  Clean: CleaningServices,
  Safety: Lock,
  Done: CheckCircle,
};

function StepSymbol({ symbol, color }: { symbol?: string; color: string }) {
  const Icon = symbol ? STEP_SYMBOL_ICON[symbol] : undefined;
  if (!Icon) return null;
  return <Icon data-testid="maintenance-step-symbol" sx={{ fontSize: 14, color, flexShrink: 0, mt: '1px' }} />;
}

// ─── Helper: Get plugin instance ────────────────────────────────────────

/** The panel's buttons are views of the `maintenance.*` commands (also when no MCP bridge runs). */
ensureMaintenanceCommandsRegistered();

function getPlugin(viewer: ReturnType<typeof useViewer>): MaintenancePluginAPI | null {
  return viewer.getPlugin<MaintenancePluginAPI>('maintenance') ?? null;
}

/**
 * Checkbox / "Got it": record the step (`maintenance.confirm`), then advance
 * (`maintenance.next`) when its rule allows it — a camera still flying leaves the step
 * confirmed and Next to the user.
 *
 * plan-2572 post-impl W2: `confirm` answers once the camera arrived. A navigation in the
 * meantime (Back, a stepper jump, a stop / restart or another guide) makes the confirm stale:
 * the auto-next runs only when the guide (procedure, mode) and the shown step are unchanged
 * and no step navigation happened since the confirm was dispatched.
 * Exported for tests.
 */
export async function confirmAndAdvance(viewer: RVViewer, stepIndex: number): Promise<void> {
  const plugin = getPlugin(viewer);
  const before = plugin?.getState();
  let navigated = false;
  const off = viewer.on('maintenance-step-changed' as string, () => { navigated = true; });
  try {
    const confirmed = await commandRegistry.execute('maintenance.confirm', { step: stepIndex },
      { origin: 'ui', viewer, buttonKey: `maintenance.confirm.${stepIndex}` });
    if (!confirmed.ok) return;
    const now = plugin?.getState();
    if (navigated || !before || !now || now.procedure !== before.procedure || now.mode !== before.mode
      || now.currentStep !== stepIndex) return;
  } finally {
    off();
  }
  if (commandRegistry.enabled('maintenance.next', undefined, viewer) !== true) return;
  await commandRegistry.execute('maintenance.next', undefined, { origin: 'ui', viewer });
}

// ─── Step Icon ──────────────────────────────────────────────────────────

function StepIcon({ stepIndex, currentStep, stepResults }: {
  stepIndex: number;
  currentStep: number;
  stepResults: (string | null)[];
}) {
  const result = stepResults[stepIndex];
  const isActive = stepIndex === currentStep;

  if (result === 'pass') {
    return <CheckCircle sx={{ fontSize: 20, color: COLOR_DONE }} />;
  }
  if (result === 'fail') {
    return <Warning sx={{ fontSize: 20, color: COLOR_WARNING }} />;
  }
  if (isActive) {
    return (
      <Box sx={{
        width: 20,
        height: 20,
        borderRadius: '50%',
        border: `2px solid ${COLOR_ACTIVE}`,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}>
        <Box sx={{
          width: 10,
          height: 10,
          borderRadius: '50%',
          bgcolor: COLOR_ACTIVE,
        }} />
      </Box>
    );
  }
  return <RadioButtonUnchecked sx={{ fontSize: 20, color: COLOR_PENDING }} />;
}

// ─── Completion UI per type ─────────────────────────────────────────────

function CompletionUI({ step, stepIndex, viewer }: {
  step: MaintenanceStep;
  stepIndex: number;
  viewer: RVViewer;
}) {
  const handleComplete = useCallback(() => { void confirmAndAdvance(viewer, stepIndex); }, [viewer, stepIndex]);
  const confirm = useCommandView({
    id: 'maintenance.confirm',
    args: () => ({ step: stepIndex }),
    buttonKey: `maintenance.confirm.${stepIndex}`,
    viewer,
    invoke: handleComplete,
  });

  switch (step.completionType) {
    case 'ConfirmWarning':
      return (
        <Box sx={{
          mt: 1.5,
          p: 1.5,
          border: `1px solid ${COLOR_WARNING}`,
          borderRadius: 1,
          bgcolor: 'rgba(239, 83, 80, 0.08)',
        }}>
          <FormControlLabel
            control={
              <Checkbox
                size="small"
                sx={{
                  color: COLOR_WARNING,
                  '&.Mui-checked': { color: COLOR_WARNING },
                }}
                disabled={confirm.disabled}
                onChange={confirm.onClick}
                inputProps={confirm.dataAttrs as React.InputHTMLAttributes<HTMLInputElement>}
              />
            }
            label={
              <Typography variant="body2" sx={{ color: COLOR_WARNING, fontWeight: 500, fontSize: 12 }}>
                {step.checkboxLabel}
              </Typography>
            }
          />
        </Box>
      );

    case 'Observation':
      return (
        <Box sx={{ mt: 1.5 }}>
          <Button
            variant="outlined"
            size="small"
            disabled={confirm.disabled}
            onClick={confirm.onClick}
            {...confirm.dataAttrs}
            sx={{
              textTransform: 'none',
              borderColor: 'rgba(255,255,255,0.2)',
              color: 'text.primary',
              fontSize: 12,
              '&:hover': { borderColor: 'rgba(255,255,255,0.4)' },
            }}
          >
            {step.checkboxLabel || 'Got it'}
          </Button>
        </Box>
      );

    case 'Checkbox':
    default:
      return (
        <Box sx={{ mt: 1.5 }}>
          <FormControlLabel
            control={
              <Checkbox
                size="small"
                sx={{
                  color: 'rgba(255,255,255,0.3)',
                  '&.Mui-checked': { color: COLOR_DONE },
                }}
                disabled={confirm.disabled}
                onChange={confirm.onClick}
                inputProps={confirm.dataAttrs as React.InputHTMLAttributes<HTMLInputElement>}
              />
            }
            label={
              <Typography variant="body2" sx={{ fontSize: 12 }}>
                {step.checkboxLabel}
              </Typography>
            }
          />
        </Box>
      );
  }
}

// ─── Mode Dialog (flythrough vs step-by-step) ───────────────────────────

function ModeDialog({ plugin, viewer }: { plugin: MaintenancePluginAPI; viewer: RVViewer }) {
  const state = plugin.getState();
  const proc = state.procedure;
  // The UI path resumes saved progress (plan-2572: explicit, never derived from the origin).
  const flythrough = useCommandView({
    id: 'maintenance.start', viewer, buttonKey: 'maintenance.start.flythrough',
    args: () => ({ procedure: proc?.name, mode: 'flythrough', resume: true }),
  });
  const stepByStep = useCommandView({
    id: 'maintenance.start', viewer, buttonKey: 'maintenance.start.stepbystep',
    args: () => ({ procedure: proc?.name, mode: 'stepbystep', resume: true }),
  });
  const cancel = useCommandView({ id: 'maintenance.stop', viewer });
  if (!proc) return null;

  return (
    <Box sx={{ p: 2, display: 'flex', flexDirection: 'column', gap: 2 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <Build sx={{ color: COLOR_ACTIVE, fontSize: 20 }} />
        <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
          {proc.name}
        </Typography>
      </Box>

      <Typography variant="body2" sx={{ color: 'text.secondary' }}>
        {proc.steps.length} steps
        {proc.estimatedMinutes > 0 ? ` / ~${proc.estimatedMinutes} min` : ''}
      </Typography>

      <Button
        variant="outlined"
        startIcon={<PlayArrow />}
        disabled={flythrough.disabled}
        title={flythrough.reason ?? undefined}
        onClick={flythrough.onClick}
        {...flythrough.dataAttrs}
        sx={{
          textTransform: 'none',
          borderColor: 'rgba(255,255,255,0.15)',
          color: 'text.primary',
          justifyContent: 'flex-start',
          '&:hover': { borderColor: 'rgba(255,255,255,0.3)' },
        }}
      >
        Overview Flythrough
      </Button>

      <Button
        variant="contained"
        startIcon={<ListAlt />}
        disabled={stepByStep.disabled}
        title={stepByStep.reason ?? undefined}
        onClick={stepByStep.onClick}
        {...stepByStep.dataAttrs}
        sx={{
          textTransform: 'none',
          bgcolor: COLOR_ACTIVE,
          color: '#000',
          justifyContent: 'flex-start',
          '&:hover': { bgcolor: '#ffb74d' },
        }}
      >
        Start Step-by-Step
      </Button>

      <Button
        size="small"
        startIcon={<Close />}
        onClick={cancel.onClick}
        {...cancel.dataAttrs}
        sx={{
          textTransform: 'none',
          color: 'text.secondary',
          justifyContent: 'flex-start',
        }}
      >
        Cancel
      </Button>
    </Box>
  );
}

// ─── Completion Summary ─────────────────────────────────────────────────

function CompletionSummary({ plugin, viewer }: { plugin: MaintenancePluginAPI; viewer: RVViewer }) {
  const state = plugin.getState();
  const proc = state.procedure;
  const exit = useCommandView({ id: 'maintenance.stop', viewer });
  if (!proc) return null;

  const passCount = state.stepResults.filter(r => r === 'pass').length;
  const failCount = state.stepResults.filter(r => r === 'fail').length;
  const totalSteps = proc.steps.length;

  return (
    <Box sx={{ p: 2, display: 'flex', flexDirection: 'column', gap: 2 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <CheckCircle sx={{ color: failCount > 0 ? COLOR_WARNING : COLOR_DONE, fontSize: 24 }} />
        <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
          {failCount > 0 ? 'Completed with Issues' : 'All Steps Completed'}
        </Typography>
      </Box>

      <Typography variant="body2" sx={{ color: 'text.secondary' }}>
        {proc.name}
      </Typography>

      <Box sx={{ display: 'flex', gap: 2 }}>
        <Box sx={{ textAlign: 'center' }}>
          <Typography variant="h5" sx={{ color: COLOR_DONE, fontWeight: 700 }}>{passCount}</Typography>
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>Passed</Typography>
        </Box>
        {failCount > 0 && (
          <Box sx={{ textAlign: 'center' }}>
            <Typography variant="h5" sx={{ color: COLOR_WARNING, fontWeight: 700 }}>{failCount}</Typography>
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>Failed</Typography>
          </Box>
        )}
        <Box sx={{ textAlign: 'center' }}>
          <Typography variant="h5" sx={{ color: COLOR_PENDING, fontWeight: 700 }}>{totalSteps - passCount - failCount}</Typography>
          <Typography variant="caption" sx={{ color: 'text.secondary' }}>Open</Typography>
        </Box>
      </Box>

      {/* Per-step results list */}
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, mt: 1 }}>
        {proc.steps.map((step, i) => {
          const result = state.stepResults[i];
          const color = result === 'pass' ? COLOR_DONE : result === 'fail' ? COLOR_WARNING : COLOR_PENDING;
          return (
            <Box key={i} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              {result === 'pass' ? (
                <CheckCircle sx={{ fontSize: 14, color }} />
              ) : result === 'fail' ? (
                <Warning sx={{ fontSize: 14, color }} />
              ) : (
                <RadioButtonUnchecked sx={{ fontSize: 14, color }} />
              )}
              <Typography variant="caption" sx={{ color, fontSize: 11 }}>
                {step.title}
              </Typography>
              {result === null && (
                <Typography variant="caption" sx={{ color: COLOR_PENDING, fontSize: FS.micro, ml: 'auto' }}>
                  Open
                </Typography>
              )}
            </Box>
          );
        })}
      </Box>

      <Button
        variant="contained"
        onClick={exit.onClick}
        {...exit.dataAttrs}
        sx={{
          textTransform: 'none',
          bgcolor: COLOR_DONE,
          color: '#000',
          mt: 1,
          '&:hover': { bgcolor: '#81c784' },
        }}
      >
        Back to Overview
      </Button>
    </Box>
  );
}

// ─── Step-by-Step Stepper ───────────────────────────────────────────────

function StepperView({ plugin, viewer, isFlythrough }: { plugin: MaintenancePluginAPI; viewer: RVViewer; isFlythrough: boolean }) {
  const state = plugin.getState();
  const proc = state.procedure;
  const exit = useCommandView({ id: 'maintenance.stop', viewer });
  const back = useCommandView({ id: 'maintenance.back', viewer });
  const next = useCommandView({ id: 'maintenance.next', viewer });
  if (!proc) return null;

  const { currentStep, stepResults, isLive } = state;
  // plan-522: the safety barrier — Next stays disabled on an unconfirmed ConfirmWarning step.
  const blockedByBarrier = !isFlythrough && next.reason === MAINTENANCE_BARRIER_HINT;
  const progressPct = proc.steps.length > 0
    ? (stepResults.filter(r => r !== null).length / proc.steps.length) * 100
    : 0;

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {/* Header */}
      <Box sx={{ p: 1.5, borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
          <IconButton
            size="small"
            onClick={exit.onClick}
            {...exit.dataAttrs}
            sx={{ p: 0.5, color: 'text.secondary' }}
          >
            <ArrowBack sx={{ fontSize: 18 }} />
          </IconButton>
          <Typography variant="body2" sx={{ color: 'text.secondary', fontSize: 11 }}>
            Back to Overview
          </Typography>
        </Box>

        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
          <Build sx={{ color: COLOR_ACTIVE, fontSize: 16 }} />
          <Typography variant="subtitle2" sx={{ fontWeight: 600, fontSize: 13 }}>
            {proc.name}
          </Typography>
        </Box>

        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Box sx={{ flex: 1 }}>
            <LinearProgress
              variant="determinate"
              value={progressPct}
              sx={{
                height: 4,
                borderRadius: 2,
                bgcolor: 'rgba(255,255,255,0.06)',
                '& .MuiLinearProgress-bar': { bgcolor: COLOR_DONE, borderRadius: 2 },
              }}
            />
          </Box>
          <Typography variant="caption" sx={{ color: 'text.secondary', fontSize: 10, whiteSpace: 'nowrap' }}>
            Step {currentStep + 1}/{proc.steps.length}
          </Typography>
        </Box>

        {isFlythrough && (
          <Typography variant="caption" sx={{ color: COLOR_ACTIVE, fontSize: 10, mt: 0.5, display: 'block' }}>
            Flythrough in progress...
          </Typography>
        )}

        {isLive && (
          <Box
            data-testid="maintenance-live-hint"
            sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mt: 0.75 }}
          >
            <SettingsInputComponent sx={{ fontSize: FS.body, color: LIVE }} />
            <Typography variant="caption" sx={{ color: INK_MID, fontSize: FS.micro, lineHeight: 1.4 }}>
              {MAINTENANCE_LIVE_HINT}
            </Typography>
          </Box>
        )}
      </Box>

      {/* Step list */}
      <Box sx={{ flex: 1, overflow: 'auto', py: 0.5 }}>
        {proc.steps.map((step, i) => (
          <StepItem
            key={i}
            step={step}
            stepIndex={i}
            currentStep={currentStep}
            stepResults={stepResults}
            isActive={i === currentStep}
            stepCount={proc.steps.length}
            viewer={viewer}
            isFlythrough={isFlythrough}
          />
        ))}
      </Box>

      {/* Navigation buttons (step-by-step only) */}
      {!isFlythrough && (
        <Box sx={{
          p: 1,
          borderTop: '1px solid rgba(255,255,255,0.06)',
          display: 'flex',
          gap: 1,
        }}>
          <Button
            size="small"
            startIcon={<NavigateBefore />}
            disabled={back.disabled}
            onClick={back.onClick}
            {...back.dataAttrs}
            sx={{
              flex: 1,
              textTransform: 'none',
              fontSize: 11,
              color: 'text.secondary',
              '&:hover': { bgcolor: 'rgba(255,255,255,0.04)' },
            }}
          >
            Prev
          </Button>
          <Tooltip title={next.reason ?? ''}>
            <Box component="span" sx={{ flex: 1, display: 'flex' }}>
              <Button
                size="small"
                endIcon={<NavigateNext />}
                disabled={next.disabled}
                onClick={next.onClick}
                {...next.dataAttrs}
                data-testid="maintenance-next"
                sx={{
                  flex: 1,
                  textTransform: 'none',
                  fontSize: 11,
                  color: COLOR_ACTIVE,
                  '&:hover': { bgcolor: 'rgba(255,167,38,0.08)' },
                  '&.Mui-disabled': { color: 'rgba(255,255,255,0.15)' },
                }}
              >
                Next
              </Button>
            </Box>
          </Tooltip>
        </Box>
      )}
      {blockedByBarrier && (
        <Typography
          variant="caption"
          data-testid="maintenance-barrier-hint"
          sx={{ px: 1.5, pb: 1, color: COLOR_WARNING, fontSize: FS.micro, display: 'block' }}
        >
          {MAINTENANCE_BARRIER_HINT}
        </Typography>
      )}
    </Box>
  );
}

// ─── Individual Step Item ───────────────────────────────────────────────

function StepItem({ step, stepIndex, currentStep, stepResults, isActive, stepCount, viewer, isFlythrough }: {
  step: MaintenanceStep;
  stepIndex: number;
  currentStep: number;
  stepResults: (string | null)[];
  isActive: boolean;
  stepCount: number;
  viewer: RVViewer;
  isFlythrough: boolean;
}) {
  // plan-522: an entry behind an unconfirmed safety step is not clickable — the goto rule says so.
  const goto = useCommandView({
    id: 'maintenance.goto', args: () => ({ step: stepIndex }), buttonKey: `maintenance.goto.${stepIndex}`, viewer,
  });
  const reachable = !goto.disabled;
  const clickable = !isFlythrough && reachable;
  const gotoClick = goto.onClick;
  // A click inside the shown step (its checkbox, its "Got it") is no jump to it.
  const handleStepClick = useCallback(() => {
    if (clickable && !isActive) gotoClick();
  }, [gotoClick, clickable, isActive]);

  return (
    <Box
      onClick={handleStepClick}
      data-testid={`maintenance-step-${stepIndex}`}
      aria-disabled={clickable ? undefined : true}
      {...goto.dataAttrs}
      sx={{
        display: 'flex',
        gap: 1,
        px: 1.5,
        py: 0.75,
        cursor: clickable ? 'pointer' : 'default',
        opacity: !isFlythrough && !reachable ? 0.5 : 1,
        bgcolor: isActive ? 'rgba(255,167,38,0.06)' : 'transparent',
        '&:hover': clickable ? { bgcolor: 'rgba(255,255,255,0.03)' } : {},
        transition: 'background-color 0.15s',
      }}
    >
      {/* Step connector line + icon */}
      <Box sx={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        width: 20,
        flexShrink: 0,
      }}>
        <StepIcon stepIndex={stepIndex} currentStep={currentStep} stepResults={stepResults} />
        {stepIndex < stepCount - 1 && (
          <Box sx={{
            width: 1,
            flex: 1,
            minHeight: 8,
            bgcolor: stepResults[stepIndex] === 'pass' ? COLOR_DONE : 'rgba(255,255,255,0.08)',
            mt: 0.5,
          }} />
        )}
      </Box>

      {/* Step content */}
      <Box sx={{ flex: 1, minWidth: 0, pb: isActive ? 1 : 0 }}>
        <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.5 }}>
          <StepSymbol
            symbol={step.symbol}
            color={isActive ? COLOR_ACTIVE : stepResults[stepIndex] === 'pass' ? COLOR_DONE : 'rgba(255,255,255,0.6)'}
          />
          <Typography
            variant="body2"
            sx={{
              fontWeight: isActive ? 600 : 400,
              fontSize: 12,
              color: isActive ? COLOR_ACTIVE : stepResults[stepIndex] === 'pass' ? COLOR_DONE : 'text.primary',
              lineHeight: 1.4,
            }}
          >
            {step.title}
          </Typography>
        </Box>

        {/* Expanded content for active step */}
        {isActive && (
          <Box sx={{ mt: 1 }}>
            {/* Warning note */}
            {step.warningNote && (
              <Box sx={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: 0.75,
                p: 1,
                mb: 1,
                borderRadius: 1,
                bgcolor: 'rgba(239, 83, 80, 0.08)',
                border: `1px solid rgba(239, 83, 80, 0.2)`,
              }}>
                <Warning sx={{ fontSize: 14, color: COLOR_WARNING, mt: 0.25 }} />
                <Typography variant="caption" sx={{ color: COLOR_WARNING, fontSize: 11, lineHeight: 1.4 }}>
                  {step.warningNote}
                </Typography>
              </Box>
            )}

            {/* Instruction text */}
            {step.instruction && (
              <Typography variant="body2" sx={{ color: 'text.secondary', fontSize: 12, lineHeight: 1.5, mb: 0.5 }}>
                {step.instruction}
              </Typography>
            )}

            {/* Document link (plan-522 Phase 6) */}
            {step.document && <StepDocumentButton link={step.document} />}

            {/* Estimated time */}
            {step.estimatedMinutes > 0 && (
              <Typography variant="caption" sx={{ color: 'text.secondary', fontSize: 10 }}>
                ~{step.estimatedMinutes} min
              </Typography>
            )}

            {/* Completion UI (only in stepbystep mode, not flythrough) */}
            {!isFlythrough && !stepResults[stepIndex] && (
              <CompletionUI step={step} stepIndex={stepIndex} viewer={viewer} />
            )}
          </Box>
        )}
      </Box>
    </Box>
  );
}

// ─── Document link (plan-522 Phase 6) ──────────────────────────────────

/**
 * "Betriebsanleitung, S. 18": resolved when the step is shown, so the click
 * opens synchronously (a new tab after an await would be blocked).
 */
function StepDocumentButton({ link }: { link: MaintenanceDocumentLink }) {
  const viewer = useViewer();
  const [resolved, setResolved] = useState<ResolvedMaintenanceDocument | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    setResolved(undefined);
    resolveMaintenanceDocument(link, viewer)
      .then((r) => { if (alive) setResolved(r); })
      .catch((e) => {
        console.warn('[MaintenancePanel] document link not resolved:', e);
        if (alive) setResolved(null);
      });
    return () => { alive = false; };
  }, [link, viewer]);

  const label = documentButtonLabel(link);
  const open = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    if (!resolved) return;
    // External: the project's mirrored copy inline at the page (docs/aas/mirror.json), else a new tab.
    // A view of `ui.panel.toggle` on the document (plan-2578 W3): the same link again closes.
    if (resolved.kind === 'external') togglePdfDocument(link.title, { type: 'external', url: resolved.href }, undefined, viewer);
    else togglePdfDocument(link.title, { type: 'blob', aasId: resolved.aasId, zipPath: resolved.zipPath }, { initialPage: resolved.page || undefined }, viewer);
  }, [resolved, link.title, viewer]);

  return (
    <Tooltip title={resolved === null ? 'Document not available' : ''}>
      <span>
        <Button
          size="small"
          variant="outlined"
          startIcon={<MenuBook sx={{ fontSize: 14 }} />}
          onClick={open}
          disabled={!resolved}
          data-testid="maintenance-step-document"
          sx={{ mt: 0.5, mb: 0.5, fontSize: 11, textTransform: 'none', py: 0.25 }}
        >
          {label}
        </Button>
      </span>
    </Tooltip>
  );
}

// ─── Main Panel Component ───────────────────────────────────────────────

export function MaintenancePanel() {
  const viewer = useViewer();
  const state = useMaintenanceMode();
  const plugin = getPlugin(viewer);

  if (!plugin || state.mode === 'idle') return null;

  return (
    <Paper
      elevation={4}
      sx={{
        width: '100%',
        maxHeight: '80vh',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        pointerEvents: 'auto',
        position: 'relative',
      }}
    >
      {/* X top right (ui-surfaces W2/W12, plan-2578): the same exit path as the
          panel's own Cancel / Back to Overview buttons, nothing new. */}
      <Tooltip title="Close">
        <IconButton
          size="small"
          aria-label="Close"
          data-testid="maintenance-close"
          onClick={() => plugin.exitMaintenance()}
          sx={{ position: 'absolute', top: 4, right: 4, zIndex: 1, color: 'text.secondary' }}
        >
          <Close sx={{ fontSize: 16 }} />
        </IconButton>
      </Tooltip>
      {state.mode === 'dialog' && <ModeDialog plugin={plugin} viewer={viewer} />}
      {state.mode === 'completed' && <CompletionSummary plugin={plugin} viewer={viewer} />}
      {(state.mode === 'stepbystep' || state.mode === 'flythrough') && (
        <StepperView plugin={plugin} viewer={viewer} isFlythrough={state.mode === 'flythrough'} />
      )}
    </Paper>
  );
}
