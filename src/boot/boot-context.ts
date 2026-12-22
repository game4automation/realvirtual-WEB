// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { DocumentOpenContext } from '../core/engine/rv-document-open';
import type { MainBootRuntime } from '../main';
import type { RVViewer } from '../core/rv-viewer';
import type { RVExtrasOverlay } from '../core/engine/rv-extras-overlay-store';
import type { fetchAppConfig } from '../core/rv-app-config';
import type { initSceneStore } from '../core/hmi/scene/scene-store-singleton';
import type { BundledModelEntry } from '../core/project/rv-bundled-document-routing';
import type { getProjectStore } from '../core/project/project-store';
import type { createAppLibraryProjectLoader } from '../core/library/library-project-backends';
import type { resolveShareBootTarget } from '../core/share/rv-share-target';
import type { InterfaceManager } from '../interfaces/interface-manager';

export interface BootContext {
  runtime: MainBootRuntime;
  appConfig: Awaited<ReturnType<typeof fetchAppConfig>>;
  perfMode: boolean;
  connectEmbedEnabled: boolean;
  LayoutPlannerPlugin: typeof import('../plugins/layout-planner').LayoutPlannerPlugin;
  viewer: RVViewer;
  ifaceManager: InterfaceManager;
  entries: BundledModelEntry[];
  publishCatalog: () => void;
  servedProjectUrl: string | null;
  servedFromQuery: boolean;
  servedProjectManifestOk: boolean;
  projectLinkError?: unknown;
  /**
   * plan-2589: set when an unqualified `?doc=` was looked up in every readable project and none
   * lists it; the projects that could not be read (no folder access, unreadable manifest).
   * Undefined = no lookup.
   */
  docLinkUnresolved?: { projectId: string; name: string; reason: 'access' | 'unreadable' }[];
  sceneStore: ReturnType<typeof initSceneStore>;
  finishBootDocumentOpen: () => void;
  lastLoadRequest: { url: string; options?: { overlay?: RVExtrasOverlay } } | null;
  loadModel: (url: string, options?: {
    overlay?: RVExtrasOverlay; identityUrl?: string; data?: ArrayBuffer; openContext?: DocumentOpenContext;
    editedScene?: boolean;
    baselinePlacements?: NonNullable<Parameters<RVViewer['loadModel']>[1]>['baselinePlacements'];
    sceneSettings?: NonNullable<Parameters<RVViewer['loadModel']>[1]>['sceneSettings'];
  }) => Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
  publishedBootMode: string | null;
  hostedStartMode: string | null;
  resumeBootMode: string | null;
  libraryProjectLoader: ReturnType<typeof createAppLibraryProjectLoader>;
  appliedLibraries: string;
  librarySignatureOf: (project: ReturnType<ReturnType<typeof getProjectStore>['getProject']>) => string;
  firebaseDemoName: string | null;
  urlGlb: string | null;
  shareBootTarget: ReturnType<typeof resolveShareBootTarget> | undefined;
  shareBootParams: URLSearchParams;
}
