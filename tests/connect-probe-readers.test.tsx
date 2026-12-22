// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { FailureHint, MCP_FAILURE_TEXT } from '../src/core/hmi/settings/ConnectChannelRow';

afterEach(cleanup);

describe('CONNECT channel diagnostic hints', () => {
  it.each(['refused-origin', 'lna-blocked', 'lna-undecided'] as const)('shows the specific %s cause and target without a download opener', failure => {
    const target = 'wss://gateway.example.com:8443/webviewer?apikey=must-not-display';
    render(<FailureHint failure={failure} port="8443" target={target} />);
    const text = screen.getByTestId('mcp-failure-hint').textContent ?? '';
    expect(text).toContain('https://gateway.example.com:8443');
    expect(text).toContain(failure === 'refused-origin' ? 'Allowed origins > Add origin' : 'local network access');
    if (failure === 'refused-origin') expect(text).toContain(location.origin);
    expect(text).not.toContain('must-not-display');
    expect(text).not.toContain('Start realvirtual CONNECT');
    expect(screen.queryByRole('link')).toBeNull();
    expect(MCP_FAILURE_TEXT[failure].status).toBeTruthy();
  });
});
