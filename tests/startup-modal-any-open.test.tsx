// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { useAnyStartupModalOpen, setStartupModalOpen, _resetStartupModalCoordinatorForTests, type StartupModalId } from '../src/core/hmi/startup-modal-coordinator';
afterEach(() => { cleanup(); _resetStartupModalCoordinatorForTests(); });
function Probe() { return <span>{String(useAnyStartupModalOpen())}</span>; }
it.each<StartupModalId>(['welcome', 'projects', 'demo-welcome', 'opener', 'autoquality', 'news'])('observes %s', id => {
 render(<Probe />); expect(screen.getByText('false')).toBeTruthy();
 act(() => setStartupModalOpen(id, true)); expect(screen.getByText('true')).toBeTruthy();
 act(() => setStartupModalOpen(id, false)); expect(screen.getByText('false')).toBeTruthy();
});
