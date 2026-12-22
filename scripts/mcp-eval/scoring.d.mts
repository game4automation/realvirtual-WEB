export interface EvalCall { tool: string; arguments?: Record<string, unknown> }
export interface EvalExpect { tool: string; match?: Record<string, unknown>; matchArgs?: Record<string, unknown> }
export interface EvalTool { name: string; description?: string; inputSchema?: Record<string, unknown> }
export interface ScoredRun {
  callCount: number; helpFirst: boolean; firstTool: string | null; hit: boolean; anyHit: boolean;
  schemaValid: boolean; schemaErrors: string[]; noCall: boolean;
}
export const HELP_TOOLS: Set<string>;
export function parseJsonArg(v: unknown): Record<string, unknown> | null;
export function callMatches(call: EvalCall | null | undefined, expectList: EvalExpect[] | undefined): boolean;
export function firstActionCall(calls: EvalCall[] | undefined): EvalCall | null;
export function isHelpFirst(calls: EvalCall[] | undefined): boolean;
export function validateValue(v: unknown, schema: unknown, path?: string): string[];
export function validateCall(call: EvalCall | null | undefined, tools: EvalTool[]): { valid: boolean; errors: string[] };
export function scoreRun(p: { calls: EvalCall[]; expect: EvalExpect[]; tools: EvalTool[] }): ScoredRun;
export function aggregate(rows: Array<Record<string, any>>): { perModel: Record<string, any>; perTask: Array<Record<string, any>> };
