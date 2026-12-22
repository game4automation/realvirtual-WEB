// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export const roboticsEntries = [
  'realvirtual-WebViewer~/src/main.ts',
  'realvirtual-WebViewer~/src/embed/rv-embed-viewer.ts',
  'realvirtual-WebViewer~/src/features/robot-quick-program.register.ts',
  'realvirtual-WebViewer-Private~/src/features/robot-program-export.register.ts',
  'realvirtual-WebViewer-Private~/src/features/robot-tool-change.register.ts',
  'realvirtual-WebViewer-Private~/src/features/robot-tool-tcp.register.ts',
];

export const roboticsRefactorModules = [
  'realvirtual-WebViewer~/src/core/hmi/rv-ik-path-field-renderer.tsx',
  'realvirtual-WebViewer~/src/core/hmi/session-overlay-commands.ts',
  'realvirtual-WebViewer~/src/core/hmi/robot-path-command-descriptors.ts',
  'realvirtual-WebViewer~/src/core/hmi/robot-reach-command.ts',
  'realvirtual-WebViewer~/src/core/hmi/rv-component-create-via.ts',
  'realvirtual-WebViewer~/src/core/hmi/robot-point-editor-persistence.ts',
  'realvirtual-WebViewer~/src/core/hmi/robot-document-writer.ts',
  'realvirtual-WebViewer~/src/core/engine/rv-ik-path.ts',
  'realvirtual-WebViewer~/src/core/engine/rv-ik-path-blend.ts',
  'realvirtual-WebViewer~/src/core/engine/rv-ik-path-external.ts',
];

// Module identities, not a regexp that silently becomes blind when a body is extracted.
// Shrink/move these deliberately together with the refactor's new module identities.
export const roboticsLazyModules = [
  'realvirtual-WebViewer~/src/core/hmi/robot-point-command-tools.ts',
  'realvirtual-WebViewer~/src/core/hmi/robot-point-external.ts',
  'realvirtual-WebViewer~/src/core/hmi/robot-point-pose.ts',
  'realvirtual-WebViewer~/src/plugins/mcp-bridge/rv-mcp-robot-tools.ts',
  'realvirtual-WebViewer~/src/plugins/mcp-bridge/rv-mcp-robot-tcp-tools.ts',
  'realvirtual-WebViewer~/src/plugins/mcp-bridge/rv-mcp-robot-check.ts',
  'realvirtual-WebViewer~/src/plugins/mcp-bridge/rv-mcp-robot-collision.ts',
  'realvirtual-WebViewer~/src/plugins/mcp-bridge/rv-mcp-robot-external.ts',
  'realvirtual-WebViewer~/src/plugins/mcp-bridge/rv-mcp-robot-pose.ts',
  'realvirtual-WebViewer~/src/plugins/mcp-bridge/rv-mcp-robot-run.ts',
  'realvirtual-WebViewer~/src/plugins/mcp-bridge/rv-mcp-robot-program-export.ts',
  'realvirtual-WebViewer~/src/core/engine/rv-collision-pose-check.ts',
  'realvirtual-WebViewer~/src/core/robot-program/rv-robot-postprocessor.ts',
  'realvirtual-WebViewer~/src/core/robot-program/rv-ik-path-to-program.ts',
  'realvirtual-WebViewer~/src/core/robot-program/vendors/rv-abb-rapid.ts',
  'realvirtual-WebViewer~/src/core/robot-program/vendors/rv-sew-srlprg.ts',
  'realvirtual-WebViewer-Private~/src/robot-program/vendors/rv-ur-script.ts',
  'realvirtual-WebViewer-Private~/src/robot-program/vendors/rv-kuka-krl.ts',
  'realvirtual-WebViewer-Private~/src/robot-program/vendors/rv-fanuc-ls.ts',
  'realvirtual-WebViewer-Private~/src/robot-program/vendors/rv-wandelbots-nova.ts',
  'realvirtual-WebViewer~/src/features/robot-quick-program.body.ts',
  'realvirtual-WebViewer-Private~/src/features/robot-program-export.body.ts',
  'realvirtual-WebViewer-Private~/src/features/robot-tool-change.body.ts',
  'realvirtual-WebViewer-Private~/src/features/robot-tool-tcp.body.ts',
];
