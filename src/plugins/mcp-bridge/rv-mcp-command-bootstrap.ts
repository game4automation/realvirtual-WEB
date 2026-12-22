// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { ensureDiagnosticsExportCommandRegistered } from '../../core/diagnostics/rv-diagnostics-command';
import { ensureMeshExportCommandsRegistered } from '../../core/hmi/commands/mesh-export-commands';
import { ensureExportBakedCommandRegistered } from '../../core/export/rv-baked-glb-export-command';
import { ensureEditorCommandsRegistered } from '../../core/hmi/editor-command-descriptors';
import { ensureAiCommandsRegistered } from '../../core/hmi/ai-command-descriptors';
import { ensureTrainingCommandsRegistered } from '../../core/hmi/training-command-descriptors';
import { ensureC4CommandsRegistered } from '../../core/hmi/c4-command-descriptors';
import { ensurePlannerCommandsRegistered } from '../layout-planner/planner-commands';
import { ensureLibrarySelectorCommandsRegistered } from '../../core/hmi/library-selector-command-descriptors';
import { ensureImportOpenCommandRegistered } from '../../core/import/rv-import-open-command';
import { ensureLibraryCommandsRegistered } from '../../core/library/library-commands';
import { ensureThumbnailCommandsRegistered } from '../../core/thumbnails/rv-thumbnail-regenerate-commands';
import { ensureOpenInEditorCommandRegistered } from '../../core/hmi/projects/document-open-in-editor-command';
import { ensureSimCommandsRegistered } from '../sim-controller/sim-commands';
import { ensurePathNetworkCommandsRegistered } from '../path-network/path-network-commands';
import { ensureDiagnoseCommandsRegistered } from '../../core/diagnostics/diagnose-command-descriptors';
import { ensureViewCommandsRegistered } from '../../core/hmi/view-commands';
import { ensureSessionOverlayCommandsRegistered } from '../../core/hmi/session-overlay-commands';
import { ensureMovableCommandsRegistered } from '../../core/hmi/movable-command-descriptors';
import { ensureComponentCommandsRegistered } from '../../core/hmi/component-commands';
import { ensureQueryCommandsRegistered } from '../../core/hmi/query-commands';
import { ensureDocumentCommandsRegistered } from '../../core/hmi/document-commands';
import { ensureSignalAutomapCommandsRegistered } from '../../core/hmi/signal-automap-commands';
import { ensureDesPlcCommandsRegistered } from '../../core/hmi/des-plc-commands';
import { ensureCameraCommandsRegistered } from '../../core/hmi/camera-commands';
import { ensureSelectionCommandsRegistered } from '../../core/hmi/selection-commands';
import { ensureUiPanelCommandsRegistered } from '../../core/hmi/ui-panel-commands';
import { ensureShareCommandsRegistered } from '../../core/share/share-commands';
import { ensureDesRunCommandsRegistered } from '../../core/hmi/des-run-commands';
import { ensureMaintenanceCommandsRegistered } from '../../core/hmi/maintenance-commands';
import { ensureDropDiagnosticsCommandsRegistered } from '../../core/hmi/drop-diagnostics-commands';
import { ensureOperatorPanelCommandsRegistered } from '../../core/hmi/operator-devices/operator-panel-commands';
import { ensureTestFaultCommandsRegistered } from '../../core/testing/test-fault-commands';
import { ensureTestCommandsRegistered } from '../../core/testing/test-commands-bootstrap';
import { ensureTestScopeCommandsRegistered } from '../../core/testing/test-scope-command-descriptors';
import { ensureSimWaitCommandRegistered } from '../../core/hmi/sim-wait-command';
import { ensureSignalTraceCommandsRegistered } from '../../core/hmi/signal-trace-commands';
import { ensureMotionCommandsRegistered } from '../../core/hmi/motion-command-descriptors';
import { ensureFmuAttachCommandRegistered } from '../../core/hmi/fmu-attach-command-descriptors';
import { ensurePlcEnsureProgramCommandRegistered } from '../../core/hmi/plc-ensure-program-command-descriptors';
import { ensurePlcProgramExportCommandRegistered } from '../../core/hmi/plc-program-export-command-descriptors';
import { ensureReferenceRetargetCommandsRegistered } from '../../core/hmi/reference-retarget-command-descriptors';
import { ensurePlcTestCommandRegistered } from '../../core/hmi/plc-test-command';
import { ensurePlcChainStatusCommandRegistered } from '../../core/hmi/plc-chain-status-command';
import { ensureUiPreviewCommandsRegistered } from '../../core/hmi/ui-preview-command-descriptors';
import { ensureSessionCommandsRegistered } from '../../core/hmi/session-command-descriptors';

/**
 * Discovery and call dispatch register different command lists. Keep them separate
 * and preserve the registration order inherited from the bridge plugin.
 */
export function ensureDiscoverCommandsRegistered(): void {
  ensureImportOpenCommandRegistered();
  ensureMeshExportCommandsRegistered();
  ensureMovableCommandsRegistered();
  ensureAiCommandsRegistered();
  // plan-641 F2: the bound aliases of macro commands announce the optional
  // `_reason/_source/_confidence` (split off centrally in `_handleCall`).
  ensureEditorCommandsRegistered();
  ensureTrainingCommandsRegistered();
  ensureC4CommandsRegistered();
  ensureSessionOverlayCommandsRegistered();
  ensureComponentCommandsRegistered();
  ensureQueryCommandsRegistered();
  ensureDocumentCommandsRegistered();
  ensureSignalAutomapCommandsRegistered();
  ensureDesPlcCommandsRegistered();
  ensureCameraCommandsRegistered();
  ensureSelectionCommandsRegistered();
  ensureUiPanelCommandsRegistered();
  ensureShareCommandsRegistered();
  ensureDesRunCommandsRegistered();
  // plan-2572: the maintenance guide (list/state read-only, playback runtime commands).
  ensureMaintenanceCommandsRegistered();

  ensureDropDiagnosticsCommandsRegistered();
  ensureViewCommandsRegistered();
  ensureSimCommandsRegistered();
  // plan-2337: the AI commissioning commands.
  ensureOperatorPanelCommandsRegistered();
  ensureSimWaitCommandRegistered();
  ensureTestCommandsRegistered();
  ensureTestScopeCommandsRegistered();
  ensureTestFaultCommandsRegistered();
  ensureSignalTraceCommandsRegistered();
  ensurePlcChainStatusCommandRegistered();
  ensurePlcTestCommandRegistered();
  ensureMotionCommandsRegistered();
  ensurePlcProgramExportCommandRegistered();
  ensurePlcEnsureProgramCommandRegistered();
  ensureFmuAttachCommandRegistered();
  ensureReferenceRetargetCommandsRegistered();
  // plan-2700: design-preview descriptors, always registered (unavailable off the dev server).
  ensureUiPreviewCommandsRegistered();
  // plan-2852 P1b B: Load GLB / Save GLB / Reset of a session-only page (open descriptors, lazy bodies).
  ensureSessionCommandsRegistered();
}

export function ensureCallCommandsRegistered(): void {
  ensureImportOpenCommandRegistered();
  ensureMeshExportCommandsRegistered();
  ensureLibrarySelectorCommandsRegistered();
  ensureMovableCommandsRegistered();
  ensureAiCommandsRegistered();
  ensureEditorCommandsRegistered();
  ensureTrainingCommandsRegistered();
  ensureC4CommandsRegistered();
  ensurePlannerCommandsRegistered();
  ensureLibraryCommandsRegistered();
  ensureThumbnailCommandsRegistered();
  ensureOpenInEditorCommandRegistered();
  ensurePathNetworkCommandsRegistered();
  ensureDiagnoseCommandsRegistered();
  ensureDiagnosticsExportCommandRegistered();
  ensureExportBakedCommandRegistered();
  ensureSimCommandsRegistered();
  ensureViewCommandsRegistered();
  ensureSessionOverlayCommandsRegistered();
  ensureComponentCommandsRegistered();
  ensureQueryCommandsRegistered();
  ensureDocumentCommandsRegistered();
  ensureSignalAutomapCommandsRegistered();
  ensureDesPlcCommandsRegistered();
  ensureCameraCommandsRegistered();
  ensureSelectionCommandsRegistered();
  ensureUiPanelCommandsRegistered();
  ensureShareCommandsRegistered();
  ensureDesRunCommandsRegistered();
  // plan-2572: the maintenance guide (list/state read-only, playback runtime commands).
  ensureMaintenanceCommandsRegistered();

  ensureDropDiagnosticsCommandsRegistered();
  // plan-2337: the AI commissioning commands.
  ensureOperatorPanelCommandsRegistered();
  ensureSimWaitCommandRegistered();
  ensureTestCommandsRegistered();
  ensureTestScopeCommandsRegistered();
  ensureTestFaultCommandsRegistered();
  ensureSignalTraceCommandsRegistered();
  ensurePlcChainStatusCommandRegistered();
  ensurePlcTestCommandRegistered();
  ensureMotionCommandsRegistered();
  ensurePlcProgramExportCommandRegistered();
  ensurePlcEnsureProgramCommandRegistered();
  ensureFmuAttachCommandRegistered();
  ensureReferenceRetargetCommandsRegistered();
  // plan-2700: design-preview descriptors, always registered (unavailable off the dev server).
  ensureUiPreviewCommandsRegistered();
  // plan-2852 P1b B: Load GLB / Save GLB / Reset of a session-only page (open descriptors, lazy bodies).
  ensureSessionCommandsRegistered();
}
