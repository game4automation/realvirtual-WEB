// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { parkRealPointer } from './setup/park-real-pointer';

it('moves the real pointer away from hovered content', async () => {
  const div = document.createElement('div');
  div.style.cssText = 'position: fixed; left: 40px; top: 40px; width: 20px; height: 20px;';
  document.body.append(div);
  try {
    await userEvent.hover(div);
    expect(div.matches(':hover')).toBe(true);

    await parkRealPointer();
    expect(div.matches(':hover')).toBe(false);
  } finally {
    div.remove();
  }
});
