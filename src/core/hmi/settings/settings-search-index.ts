// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { SettingsSearchEntry } from '../../rv-ui-plugin';
import type { FixedSettingsId } from '../settings-sections';
import { isReleased } from '../../rv-release-gate';

/** Loaded only when settings search receives focus. */
export const FIXED_SETTINGS_SEARCH: Record<FixedSettingsId, readonly SettingsSearchEntry[]> = {
  document: [
    ...(isReleased('library.online-app-wide') ? [{ label: 'Libraries', anchor: 'document-libraries', keywords: ['online library', 'library'] }] : []),
    ...(isReleased('modelSettings.topNode') ? [
    { label: 'Model settings', keywords: ['document', 'physics', 'controller', 'libraries',
      'Step rate', 'Start view', 'Grid', 'simulation', 'Hz', 'fixedTimeStepHz', 'camera', 'workspace', 'snap', 'gridSizeMm'] },
  ] : []),
  ],
  "security": [
    {
      "label": "Security",
      "keywords": [
        "security",
        "script",
        "consent",
        "origin",
        "trust"
      ]
    }
  ],
  "visual": [
    ...(isReleased('hierarchy.selectionSignals') ? [
      { label: 'Signals mode', anchor: 'visual-hierarchy', keywords: ['selection', 'hover', 'off'] },
      { label: 'Open hierarchy on 3D click', anchor: 'visual-hierarchy' },
    ] : []),
    {
      "label": "Visual"
    },
    {
      "label": "Visual Presets",
      "anchor": "visual-presets",
      "keywords": [
        "visual",
        "presets"
      ]
    },
    {
      "label": "Render Mode",
      "anchor": "visual-rendermode",
      "keywords": [
        "visual",
        "rendermode"
      ]
    },
    {
      "label": "Environment / Floor",
      "anchor": "visual-environment",
      "keywords": [
        "visual",
        "environment",
        "background",
        "floor",
        "grid",
        "sky",
        "hdr"
      ]
    },
    {
      "label": "Reflections",
      "anchor": "visual-unlit-reflections",
      "keywords": [
        "visual",
        "unlit",
        "reflections"
      ]
    },
    {
      "label": "Tone Mapping",
      "anchor": "visual-tonemapping",
      "keywords": [
        "visual",
        "tonemapping",
        "exposure",
        "tone mapping",
        "contrast"
      ]
    },
    {
      "label": "Lighting & Shadows",
      "anchor": "visual-lighting",
      "keywords": [
        "shadow",
        "shadows",
        "light",
        "sun"
      ]
    },
    {
      "label": "Post-Processing",
      "anchor": "visual-postfx",
      "keywords": [
        "ssao",
        "ao",
        "gtao",
        "n8ao",
        "ambient occlusion",
        "bloom"
      ]
    },
    {
      "label": "Toon",
      "anchor": "visual-toon-shading",
      "keywords": [
        "visual",
        "toon",
        "shading"
      ]
    },
    {
      "label": "Edge",
      "anchor": "visual-toon-edge",
      "keywords": [
        "visual",
        "toon",
        "edge"
      ]
    },
    {
      "label": "Display",
      "anchor": "visual-display",
      "keywords": [
        "fps",
        "frame rate",
        "cap",
        "antialias",
        "pixel ratio",
        "resolution",
        "quality"
      ]
    },
    {
      "label": "Renderer",
      "anchor": "visual-renderer",
      "keywords": [
        "visual",
        "renderer"
      ]
    },
    {
      "label": "Camera",
      "anchor": "visual-camera",
      "keywords": [
        "visual",
        "camera",
        "projection",
        "perspective",
        "orthographic",
        "fov",
        "field of view",
        "clipping"
      ]
    }
  ],
  "mouse": [
    {
      "label": "Mouse & Touch"
    },
    {
      "label": "Navigation Sensitivity",
      "anchor": "mouse-navigation",
      "keywords": [
        "mouse",
        "navigation",
        "orbit",
        "pan",
        "zoom",
        "sensitivity",
        "touch"
      ]
    }
  ],
  "simulation": [
    {
      "label": "Simulation"
    },
    {
      "label": "Background",
      "anchor": "simulation-background",
      "keywords": [
        "simulation",
        "background",
        "hidden",
        "tab",
        "keep simulating",
        "covered window"
      ]
    },
    {
      "label": "Drop detection",
      "anchor": "simulation-drop-detection",
      "keywords": [
        "simulation",
        "drop",
        "detection"
      ]
    },
    {
      "label": "Physics",
      "anchor": "simulation-physics",
      "keywords": [
        "simulation",
        "physics",
        "gravity",
        "collision",
        "solver"
      ]
    },
    {
      "label": "Simulation step",
      "anchor": "simulation-step",
      "keywords": [
        "simulation",
        "step",
        "hz",
        "fixed timestep",
        "rate"
      ]
    }
  ],
  "interfaces": [
    {
      "label": "Interfaces"
    },
    {
      "label": "Interface Protocol",
      "anchor": "interfaces-protocol",
      "keywords": [
        "interfaces",
        "protocol"
      ]
    },
    {
      "label": "Connection",
      "anchor": "interfaces-connection",
      "keywords": [
        "interfaces",
        "connection"
      ]
    },
    {
      "label": "MQTT Broker",
      "anchor": "interfaces-mqtt",
      "keywords": [
        "interfaces",
        "mqtt",
        "broker",
        "port",
        "username",
        "password"
      ]
    },
    {
      "label": "Connection Control",
      "anchor": "interfaces-control",
      "keywords": [
        "interfaces",
        "control"
      ]
    },
    {
      "label": "Status",
      "anchor": "interfaces-status",
      "keywords": [
        "interfaces",
        "status"
      ]
    },
    {
      "label": "Signal Display",
      "anchor": "interfaces-signal-display",
      "keywords": [
        "interfaces",
        "signal",
        "display"
      ]
    }
  ],
  "multiuser": [
    {
      "label": "Multiuser"
    },
    {
      "label": "Multiuser",
      "anchor": "multiuser-general",
      "keywords": [
        "multiuser",
        "general"
      ]
    },
    {
      "label": "Connection",
      "anchor": "multiuser-connection",
      "keywords": [
        "multiuser",
        "connection"
      ]
    },
    {
      "label": "Connected Users",
      "anchor": "multiuser-players",
      "keywords": [
        "multiuser",
        "players"
      ]
    }
  ],
  "mcp": [
    {
      "label": "AI",
      "keywords": [
        "ai",
        "mcp",
        "claude",
        "agent"
      ]
    },
    {
      "label": "Set up AI",
      "anchor": "ai-setup",
      "keywords": [
        "ai",
        "setup",
        "enable",
        "claude",
        "codex",
        "checklist"
      ]
    },
    {
      "label": "AI control",
      "anchor": "mcp-bridge",
      "keywords": [
        "ai",
        "claude",
        "agent",
        "mcp",
        "bridge"
      ]
    },
    {
      "label": "Setup \u2014 other AI clients and fallback",
      "anchor": "mcp-setup",
      "keywords": [
        "mcp",
        "setup"
      ]
    },
    {
      "label": "Registered Tools",
      "anchor": "mcp-tools",
      "keywords": [
        "mcp",
        "tools"
      ]
    },
    {
      "label": "Server Log",
      "anchor": "mcp-server-log",
      "keywords": [
        "mcp",
        "server",
        "log"
      ]
    },
    {
      "label": "CONNECT RAG / LLM",
      "anchor": "connect-rag",
      "keywords": [
        "connect",
        "rag"
      ]
    },
    {
      "label": "CONNECT channel",
      "anchor": "connect-channel",
      "keywords": [
        "connect",
        "channel"
      ]
    }
  ],
  "groups": [
    {
      "label": "Groups"
    },
    {
      "label": "Default Visibility",
      "anchor": "groups-default-visibility",
      "keywords": [
        "groups",
        "default",
        "visibility"
      ]
    },
    {
      "label": "Excluded from Overlay",
      "anchor": "groups-excluded-from-overlay",
      "keywords": [
        "groups",
        "excluded",
        "from",
        "overlay"
      ]
    }
  ],
  "model": [
    {
      "label": "Backup"
    },
    {
      "label": "Settings",
      "anchor": "model-settings",
      "keywords": [
        "model",
        "settings"
      ]
    },
    {
      "label": "Reset",
      "anchor": "model-reset",
      "keywords": [
        "model",
        "reset"
      ]
    },
    {
      "label": "Legacy Data",
      "anchor": "model-legacy",
      "keywords": [
        "model",
        "legacy"
      ]
    },
    {
      "label": "Imported CAD Data",
      "anchor": "model-cad-cache",
      "keywords": [
        "model",
        "cad",
        "cache"
      ]
    },
    {
      "label": "Privacy",
      "anchor": "model-privacy",
      "keywords": [
        "model",
        "privacy",
        "consent",
        "telemetry",
        "analytics"
      ]
    },
    {
      "label": "Old Working Folder",
      "anchor": "model-workfolder-migration",
      "keywords": [
        "model",
        "workfolder",
        "migration"
      ]
    }
  ],
  "devtools": [
    {
      "label": "Dev Tools"
    },
    {
      "label": "Asset cache",
      "anchor": "devtools-asset-cache",
      "keywords": [
        "devtools",
        "asset",
        "cache"
      ]
    },
    {
      "label": "Features",
      "anchor": "devtools-features",
      "keywords": [
        "devtools",
        "features"
      ]
    },
    {
      "label": "3D Backend (experimental)",
      "anchor": "devtools-render-backend",
      "keywords": [
        "devtools",
        "render",
        "backend"
      ]
    },
    {
      "label": "Profiler",
      "anchor": "devtools-profiler",
      "keywords": [
        "devtools",
        "profiler",
        "performance",
        "timing",
        "memory"
      ]
    },
    {
      "label": "Rendering",
      "anchor": "devtools-rendering",
      "keywords": [
        "devtools",
        "rendering"
      ]
    },
    {
      "label": "Scene (from GLB)",
      "anchor": "devtools-scene",
      "keywords": [
        "devtools",
        "scene"
      ]
    },
    {
      "label": "Bake",
      "anchor": "devtools-bake",
      "keywords": [
        "devtools",
        "bake"
      ]
    },
    {
      "label": "Load Diagnostics",
      "anchor": "devtools-load-diagnostics",
      "keywords": [
        "devtools",
        "load",
        "diagnostics"
      ]
    },
    {
      "label": "Optimization (loader pipeline)",
      "anchor": "devtools-optimization",
      "keywords": [
        "devtools",
        "optimization"
      ]
    },
    {
      "label": "Picking & Highlight",
      "anchor": "devtools-picking",
      "keywords": [
        "devtools",
        "picking"
      ]
    },
    {
      "label": "GPU",
      "anchor": "devtools-gpu",
      "keywords": [
        "devtools",
        "gpu"
      ]
    },
    {
      "label": "Performance Budget",
      "anchor": "devtools-performance-budget",
      "keywords": [
        "devtools",
        "performance",
        "budget"
      ]
    },
    {
      "label": "GPU Benchmark",
      "anchor": "devtools-gpu-benchmark",
      "keywords": [
        "devtools",
        "gpu",
        "benchmark"
      ]
    },
    {
      "label": "Library Cache",
      "anchor": "devtools-library-cache",
      "keywords": [
        "devtools",
        "library",
        "cache"
      ]
    }
  ],
  "tests": [
    {
      "label": "Tests"
    },
    {
      "label": "Tests",
      "anchor": "tests",
      "keywords": [
        "tests"
      ]
    }
  ],
  "help": [
    {
      "label": "Help & diagnostics"
    }
  ]
};
