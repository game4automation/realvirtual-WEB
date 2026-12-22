// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { act, fireEvent, screen, waitForElementToBeRemoved } from '@testing-library/react';
import { expect, vi } from 'vitest';
import type { RVViewer } from '../../src/core/rv-viewer';
import { nativeConsentModel } from '../../src/core/hmi/rv-native-consent-model';
import { subscribeNativeConsent } from '../../src/core/project/rv-native-consent-events';
import { regenerateNativeConsentFamilies } from '../../src/core/editor/rv-native-consent-regenerate';

const contentReady = import('../../src/core/hmi/NativeConsentContent');
await contentReady;
await Promise.all([
  import('../../src/core/engine/rv-parametric-consent'),
  import('../../src/core/engine/rv-parametric-glb-transform'),
]);

function whenQuestion(viewer: RVViewer, pending: boolean): Promise<void> {
  const matches = () => (nativeConsentModel(viewer).keys.length > 0) === pending;
  if (matches()) return Promise.resolve();
  return new Promise(resolve => {
    const check = () => { if (matches()) { off(); resolve(); } };
    const off = subscribeNativeConsent(check);
    check();
  });
}

export async function nativeDialog(viewer: RVViewer) {
  await act(async () => {
    await whenQuestion(viewer, true);
    await viewer.whenSceneReady();
    await contentReady;
  });
  // Consent state and scene readiness do not signal the host's React commit:
  // its own import().then(setContent) can still be pending after the preload.
  // Observe that commit only after the real intake/scene completion above;
  // all lazy modules have already loaded outside the test's time budget.
  return screen.findByRole('dialog', { name: 'Run component code?' });
}

export async function closedNativeDialog(viewer: RVViewer) {
  await act(async () => { await whenQuestion(viewer, false); });
  // Only the real MUI exit remains once the question has been answered. Start
  // observing removal after that state, so module loading consumes no DOM budget.
  const element = screen.queryByRole('dialog');
  if (element) await waitForElementToBeRemoved(element);
  expect(screen.queryByRole('dialog')).toBeNull();
}

/** Observe the real post-answer action, including command-only empty byte keys.
 * The dialog tests install vi.mock(..., { spy: true }); no ESM spyOn is used.
 * Each test file resolves its original implementation with vi.importActual:
 * browser stack importers in shared helpers are not filesystem module IDs. */
export async function answerNativeDialog(viewer: RVViewer, answer: string,
  regenerate: typeof regenerateNativeConsentFamilies,
  click: (element: HTMLElement) => unknown = fireEvent.click) {
  const button = screen.getByRole('button', { name: answer });
  const regenerated = answer === "Don't run" ? undefined : new Promise<void>((resolve, reject) => {
    vi.mocked(regenerateNativeConsentFamilies).mockImplementationOnce((...args) => {
      const result = regenerate(...args);
      result.then(resolve, reject);
      return result;
    });
  });
  await click(button);
  if (regenerated) await act(async () => { await regenerated; });
  await closedNativeDialog(viewer);
}
