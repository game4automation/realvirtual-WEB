// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { formatDecimal } from '../../core/hmi/rv-number-format';
import { readStatus, type RenderTimingStatus } from '../../core/engine/rv-render-stats';
import type { RenderTimingHost } from '../../core/engine/rv-render-timing';

export function readRenderTime(loop: RenderTimingHost) {
  return formatRenderTime(readStatus(loop));
}

export function formatRenderTime(render: RenderTimingStatus): string | null {
  if (!('cpuMsP95' in render) || render.cpuMsP95 == null) return null;
  const cpu = `${formatDecimal(render.cpuMsP95, 1)} ms (${formatDecimal(render.cpuSamples, 0)} frames)`;
  return render.gpuMsP95 == null ? cpu : `${cpu} · GPU ${formatDecimal(render.gpuMsP95, 1)} ms`;
}
