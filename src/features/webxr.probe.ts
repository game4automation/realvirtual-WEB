// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * WebXR on every document, loaded only where the browser can present it.
 *
 * `main.ts` reaches this module through one `import()` after the core plugins, so it is
 * neither in the startup graph nor in the embed. It only asks the browser: a secure
 * context, `navigator.xr`, a WebGL renderer and `isSessionSupported('immersive-vr' |
 * 'immersive-ar')`. Only on a yes does it declare the `webxr` feature and activate it;
 * the body — and with it `WebXRPlugin` and three's XR addons — never loads otherwise.
 * Trigger `idle`: a background activation shows no loading hint.
 */

import type { RVViewer } from '../core/rv-viewer';

export const WEBXR_FEATURE = 'webxr';

/** What the probe reads from the browser; injectable for tests. */
export interface WebXRProbeEnv {
  secure: boolean;
  xr: Pick<XRSystem, 'isSessionSupported'> | undefined;
}

function browserEnv(): WebXRProbeEnv {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  return { secure: globalThis.isSecureContext === true, xr: nav?.xr };
}

//! True when an immersive session can start here; then the `webxr` feature is active.
export async function probeWebXR(
  viewer: Pick<RVViewer, 'isWebGPU' | 'features'>,
  env: WebXRProbeEnv = browserEnv(),
): Promise<boolean> {
  const xr = env.xr;
  if (!env.secure || !xr || viewer.isWebGPU) return false;
  const supported = (mode: XRSessionMode): Promise<boolean> =>
    xr.isSessionSupported(mode).catch(() => false);
  const [vr, ar] = await Promise.all([supported('immersive-vr'), supported('immersive-ar')]);
  if (!vr && !ar) return false;
  if (!viewer.features.isDeclared(WEBXR_FEATURE)) {
    viewer.features.define({
      id: WEBXR_FEATURE, label: 'VR / AR', origin: 'core', activation: ['idle'],
      load: () => import('./webxr.body'),
    });
  }
  await viewer.features.ensure(WEBXR_FEATURE, 'idle');
  return true;
}
