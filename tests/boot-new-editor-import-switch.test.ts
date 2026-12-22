// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it, vi } from 'vitest';
import { openNewEditorImport } from '../src/boot/boot-start-model';
it('opens import for a new editor and suppresses it with import=0', async () => {
  const request = vi.fn();
  await openNewEditorImport(new URLSearchParams('doc=new&mode=editor'), request);
  expect(request).toHaveBeenCalledOnce();
  request.mockClear();
  await openNewEditorImport(new URLSearchParams('doc=new&mode=editor&import=0'), request);
  await openNewEditorImport(new URLSearchParams('doc=existing&mode=editor'), request);
  expect(request).not.toHaveBeenCalled();
});
