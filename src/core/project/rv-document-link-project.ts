// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-document-link-project — which `?project=` a document link written now carries (plan-2589,
 * LOP #663). A document id is unique only per project, so every link the viewer writes names the
 * open project: the address bar, "Open in new tab", the welcome links, the planner entry and
 * `link.compose`. It is null when a link must not name one:
 *
 *  - nothing is open;
 *  - a served deploy (`?projectUrl=` or `settings.json` `projectUrl`, plan-759): its URL decides
 *    the project for every project the page opens, the browser project included, and `?project=`
 *    would only select within that deploy;
 *  - a hosted project served from another deploy root (a remote backend);
 *  - the public demo build, which keeps its links as opened (terms-gate contract; curated ids).
 *
 * The project is written by id, never by name (node-identity 13).
 */

import { getProjectStore, type ProjectStore } from './project-store';

let servedDeploy = false;

/** The boot marks a served deploy once it has resolved the served project URL. */
export function setServedDeploy(served: boolean): void {
  servedDeploy = served;
}

/** The `?project=` value for a document link written now, or null (see the module header). */
export function documentLinkProjectId(
  store: Pick<ProjectStore, 'getProject' | 'getBackend'> & Partial<Pick<ProjectStore, 'listRemoteBackends'>> = getProjectStore(),
): string | null {
  if (__RV_TERMS_GATE__ === 'demo' || servedDeploy) return null;
  try {
    const project = store.getProject();
    const backend = store.getBackend();
    if (!project?.id || !backend) return null;
    // By id: the active backend is wrapped (`withConnectConfigNotifier`), never the cached instance.
    if ((store.listRemoteBackends?.() ?? []).some(remote => remote.id === backend.id)) return null;
    return project.id;
  } catch {
    // A half-built store (early boot, a partial test double) names no project: a link without one
    // is still resolved by the viewer, a wrong one would not be.
    return null;
  }
}
