// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { registerInspectorComponentGroup } from './rv-inspector-component-group-registry';

// Only public composition metadata; optional facets are registered by their owners.
// Core UI uses its own registration id (e.g. connection-mode); there is no shared core owner id.
registerInspectorComponentGroup({ owner: 'robot-point', id: 'robot-point', anchor: 'IKTarget', label: 'Robot point' });
