// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../src/plugins/mcp-bridge');

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? sources(path) : /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/** Read the decorated tool list without loading the viewer or any private implementation. */
function toolNames(source: string): string[] {
  const names: string[] = [];
  const file = ts.createSourceFile('tools.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  function visit(node: ts.Node): void {
    if (ts.isMethodDeclaration(node)) {
      const decorators = ts.getDecorators(node) ?? [];
      if (decorators.some(decorator => ts.isCallExpression(decorator.expression)
        && decorator.expression.expression.getText(file) === 'McpTool')) {
        names.push(node.name.getText(file).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase());
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return names;
}

const isSupportTool = (name: string) => /diagnostic|report|suggestion|support|suggest_improvement/.test(name);

describe('diagnostics support uploads stay outside the MCP tool list', () => {
  it('has no report, suggestion or diagnostics send tool in the viewer bridge', () => {
    const files = sources(ROOT);
    const tools = files.flatMap(path => toolNames(readFileSync(path, 'utf8')));
    expect(tools).toContain('web_execute');
    expect(tools).toContain('web_query');
    expect(tools.filter(isSupportTool)).toEqual([]);
    for (const path of files) {
      expect(readFileSync(path, 'utf8'), path)
        .not.toMatch(/rv-diagnostics-send|sendDiagnosticsSnapshot|\/diag\/(?:send|snapshot)(?:[/'"`]|$)/);
    }
  });

  it('recognises a newly decorated report or suggestion tool', () => {
    const names = toolNames(`class Tools {
      @McpTool('Report a problem') async webReportProblem() {}
      @McpTool('Suggest an improvement') async webSuggestImprovement() {}
      @McpTool('Upload diagnostics') async webDiagnosticsSend() {}
    }`);
    expect(names.filter(isSupportTool)).toEqual(['web_report_problem', 'web_suggest_improvement', 'web_diagnostics_send']);
  });
});
