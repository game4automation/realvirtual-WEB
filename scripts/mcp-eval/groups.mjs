// Shared tool grouping for measure / scan (plan-2471).
export const CONNECT_OWN = new Set(['web_call_pending', 'web_tab_list', 'web_status']);
// Names that survive plan-2471 under the same name (plan 2.3 "Bleiben" + web_screenshot, whose schema changes but not its name).
export const SURVIVING_NAMES = new Set([
  'web_status', 'web_help', 'web_commands', 'web_execute', 'web_query', 'web_batch', 'web_eye',
  'web_record_video', 'web_ping', 'web_call_pending', 'web_tab_list', 'web_screenshot',
]);
export function groupOf(name) {
  if (CONNECT_OWN.has(name)) return 'connect-own';
  if (name.startsWith('web_')) return 'browser';
  return 'gateway';
}
export function toolsOf(snapshot) { return Array.isArray(snapshot) ? snapshot : snapshot.tools; }
