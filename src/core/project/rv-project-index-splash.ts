// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { formatProjectIndexProgress, subscribeProjectIndexStatus } from './rv-project-index-status';

// Later index runs must not overwrite a model load using the same overlay.
let firstIndexRun = true;

/**
 * A status line in the splash before any model loads — the project index
 * (plan-786) reports its progress here ("Indexing project · …"). Writes the
 * label that otherwise says "Starting…"; a model load replaces it.
 */
export function subscribeProjectIndexSplash(): () => void {
  if (!firstIndexRun) return () => {};
  firstIndexRun = false;
  if (typeof document === 'undefined') return () => {};
  const loadingOverlay = document.getElementById('loading-overlay');
  const loadingLabel = document.getElementById('loading-label');
  return subscribeProjectIndexStatus(status => {
    const line = formatProjectIndexProgress(status);
    if (line && loadingOverlay && loadingLabel && !loadingOverlay.classList.contains('hidden')) {
      loadingLabel.textContent = `${line} `;
    }
  });
}
