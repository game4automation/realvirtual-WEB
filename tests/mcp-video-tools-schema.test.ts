// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { allSchemas } from './helpers/mcp-schemas';

it('web_record_video requires numeric seconds and accepts optional numeric fps, width and height', () => {
  const tool = allSchemas().find((schema) => schema.name === 'web_record_video');
  expect(tool).toBeDefined();
  const { properties, required } = tool!.inputSchema;
  expect(properties.seconds.type).toBe('number');
  expect(required).toContain('seconds');
  for (const name of ['fps', 'width', 'height']) {
    expect(properties[name].type).toBe('number');
    expect(required).not.toContain(name);
  }
});
