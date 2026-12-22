// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVExtensionPluginFactory } from '@rv/core/rv-extension-loader';
import './example-component';
import { ExamplePlugin } from './example-plugin';

// Factories isolate constructor failures; component registration runs on import.
export const plugins: readonly RVExtensionPluginFactory[] = [() => new ExamplePlugin()];
