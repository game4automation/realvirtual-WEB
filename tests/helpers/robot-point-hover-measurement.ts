// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Object3D, PerspectiveCamera, Scene } from 'three';
import { GizmoOverlayManager } from '../../src/core/engine/rv-gizmo-manager';
import { RobotPointMarkers } from '../../src/core/engine/rv-robot-point-markers';
import { drawnRobotPoints } from '../../src/core/engine/rv-robot-tools-port';

/** Browser measurement hook, not an automatically run benchmark. Import in a
 * Vite browser context and call for 20 (DemoRobotIK-sized) and 300 markers.
 * Measures marker hover, including projection/visibility/material/cursor work;
 * excludes fixture creation and the separate geometry-backend hover ray.
 * Warm up first; run without other test/build load. R16 target: p95 <= 1 ms.
 */
export function measureRobotPointHover(count: 20 | 300, samples = 2000) {
  if (!Number.isInteger(samples) || samples < 100) throw new Error('Use at least 100 samples');
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'position:fixed;left:0;top:0;width:1000px;height:800px';
  document.body.append(canvas);
  const scene = new Scene(), camera = new PerspectiveCamera(50, 1.25, .1, 100);
  camera.position.z = 8; camera.updateMatrixWorld(true);
  const gizmos = new GizmoOverlayManager(scene), handles = [];
  const picker = new RobotPointMarkers({ scene, camera, renderer: { domElement: canvas },
    raycastManager: null, pointerPickBlocked: false, registry: null, selectionManager: { select() {} } });
  try {
    const columns = Math.ceil(Math.sqrt(count * 1.25)), rows = Math.ceil(count / columns);
    for (let i = 0; i < count; i++) {
      const node = new Object3D();
      node.position.set(((i % columns) / Math.max(1, columns - 1) - .5) * 7,
        (Math.floor(i / columns) / Math.max(1, rows - 1) - .5) * 5, 0);
      scene.add(node);
      const handle = gizmos.create(node, { shape: 'sphere', color: 0xce93d8, opacity: .95,
        size: .28, attachToNode: true, excludeFromRaycast: true });
      handles.push(handle); drawnRobotPoints.set(handle, { node, path: node, robot: node });
    }
    scene.updateMatrixWorld(true);
    // Sweep the whole canvas, including empty pixels, rather than time one hit.
    const events = Array.from({ length: 128 }, (_, i) => new PointerEvent('pointermove', {
      clientX: (i * 97) % 1000, clientY: (i * 61) % 800, buttons: 0,
    }));
    for (let i = 0; i < 1000; i++) picker.hover(events[i % events.length]);
    const times = new Float64Array(samples);
    for (let i = 0; i < samples; i++) {
      const start = performance.now(); picker.hover(events[i % events.length]); times[i] = performance.now() - start;
    }
    times.sort();
    return { markers: count, samples, p50Ms: times[Math.ceil(samples * .5) - 1],
      p95Ms: times[Math.ceil(samples * .95) - 1], maxMs: times[samples - 1] };
  } finally {
    picker.dispose(); for (const handle of handles) drawnRobotPoints.delete(handle);
    gizmos.destroy(); canvas.remove();
  }
}
