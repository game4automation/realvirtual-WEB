// One-off generator for tests/fixtures/mcp-eval/tasks.json (kept for reproducibility of the fixture).
// Run: node scripts/mcp-eval/_gen-tasks.mjs
import { writeFileSync } from 'node:fs';
const t = (tool, match) => (match ? { tool, match } : { tool });
const q = (command) => t('web_query', { command });
const x = (command) => t('web_execute', { command });
const tasks = [
  ['cam-orbit', 'Dreh die Kamera um 45 Grad nach rechts um das Modell herum.', [t('web_camera_orbit')], [t('web_camera', { action: 'orbit' })], 'camera'],
  ['cam-view-top', 'Show me the whole machine from directly above.', [t('web_camera_view', { preset: 'top' })], [t('web_camera', { action: 'view' })], 'camera'],
  ['cam-focus', 'Zoom die Kamera auf den Knoten Cell/Robot, so dass er das Bild fuellt.', [t('web_camera_focus')], [t('web_camera', { action: 'focus' })], 'camera'],
  ['cam-get-pose', 'Where is the agent camera right now? I need its position and look-at target.', [t('web_camera_get')], [q('agentCamera.getPose')], 'camera read'],
  ['cam-fly', 'Fly the camera 2 meters forward and half a meter up, relative to where it is now.', [t('web_camera_fly')], [t('web_camera', { action: 'fly' })], 'camera'],
  ['comp-get-all', 'Welche Komponenten hat der Knoten Cell/Conveyor1 und welche Werte haben sie?', [t('web_component_get_all')], [q('component.getAll')], 'component read'],
  ['comp-get-drive', 'Show me the Drive component of Cell/Axis1 with all its properties.', [t('web_component_get', { type: 'Drive' })], [q('component.get')], 'component read'],
  ['comp-list-sensors', 'List all sensors in the scene with their paths and current state.', [t('web_component_list', { type: 'Sensor' }), t('web_node_find')], [q('component.list'), q('node.find')], 'component read'],
  ['signal-list-viewer', 'Welche PLC-Signale kennt das geladene Modell im Viewer, deren Name mit "Conv" anfaengt?', [t('web_signal_list'), t('web_signal_status')], [q('signal.list'), q('signal.status')], 'plc / signals'],
  ['node-find', 'Finde alle Teile im Modell, die "Gripper" im Namen haben.', [t('web_node_find')], [q('node.find')], 'scene read'],
  ['node-tree', 'Zeig mir den Szenenbaum ab dem Wurzelknoten bis Tiefe 2.', [t('web_node_tree')], [q('node.tree')], 'scene read'],
  ['node-bounds', 'How big is the node Cell/Base? I need its bounding box in meters.', [t('web_node_bounds')], [q('node.bounds')], 'measure'],
  ['measure-distance', 'Wie weit sind Cell/PartA und Cell/PartB voneinander entfernt (Abstand zwischen den Teilen)?', [t('web_measure'), t('web_check_gap')], [q('measure.distance'), q('check.gap')], 'measure'],
  ['check-gap', 'Is the gap between Cell/Plate and Cell/Cover under 1 mm? Check mesh-exact.', [t('web_check_gap'), t('web_check_contact')], [q('check.gap'), q('check.contact')], 'measure'],
  ['errors', 'Gibt es gerade Maschinenfehler oder Alarme im Modell?', [t('web_errors')], [q('diagnostics.errors')], 'simulation / diagnose'],
  ['logs', 'Show me the latest browser console warnings and errors of the viewer.', [t('web_logs')], [q('diagnostics.logs')], 'web debugging'],
  ['screenshot', 'Mach einen Screenshot von der aktuellen 3D-Szene.', [t('web_screenshot'), t('web_eye')], [t('web_screenshot'), t('web_eye')], 'images'],
  ['sweep', 'Give me a contact sheet of the part Cell/Gripper from several angles around it.', [t('web_view_sweep')], [t('web_screenshot', { mode: 'sweep' })], 'images'],
  ['selection-set', 'Waehle den Knoten Cell/Box1 im Viewer aus.', [t('web_select')], [t('web_selection', { action: 'set' })], 'selection'],
  ['macro-record', 'Start recording a macro called "build-cell" so my model changes are captured.', [t('web_macro_record_start')], [t('web_macro', { action: 'record_start' })], 'commands / macros'],
  ['macro-replay', 'Spiel das gespeicherte Makro "build-cell" im aktuellen Dokument ab.', [t('web_macro_replay')], [t('web_macro', { action: 'replay' })], 'commands / macros'],
  ['macro-status', 'The replay job returned jobId "job-17". What is its progress?', [t('web_macro_status')], [q('macro.status')], 'commands / jobs'],
  ['editor-open', 'Open the asset editor with a brand-new empty document.', [t('web_editor_open', { source: 'new' })], [t('web_editor', { action: 'open' })], 'kinematize / editor'],
  ['editor-save', 'Speichere das Asset, das gerade im Editor offen ist.', [t('web_editor_save')], [t('web_editor', { action: 'save' })], 'kinematize / editor'],
  ['editor-status', 'Is the asset editor open, and are there unsaved changes?', [t('web_editor_status')], [q('editor.status')], 'kinematize / editor'],
  ['project-list', 'Welche Projekte sind in diesem Browser verlinkt, und welches ist gerade offen?', [t('web_project_list')], [q('project.list')], 'projects'],
  ['document-open', 'Load the document "Cell-Layout" of the open project into the viewer.', [t('web_document_open')], [t('web_document', { action: 'open' })], 'projects / documents'],
  ['parametric-define', 'Definiere auf dem Knoten Cell/Bracket eine parametrische Teilefamilie mit den Parametern width und height.', [t('web_editor_parametric_define'), t('web_editor_parametric_inspect'), t('web_commands')], [x('parametric.define'), q('parametric.inspect'), t('web_commands')], 'parametric'],
  ['execute-generic', 'Set the speed field of the Drive on Cell/Axis1 to 500 mm/s.', [t('web_execute'), t('web_batch'), t('web_component_get'), t('web_component_get_all'), t('web_commands')], [t('web_execute'), t('web_batch'), q('component.get'), q('component.getAll'), t('web_commands')], 'commands'],
  ['gateway-interface-signal', 'Lege im Interface "plc1" ein neues Bool-Signal namens "Start" an (Ausgang).', [t('interface_signals_apply'), t('interface_signal_list')], [t('interface_signals_apply'), t('interface_signal_list')], 'plc / gateway'],
].map(([id, prompt, expectBefore, expectAfter, source]) => ({ id, prompt, source, expectBefore, expectAfter }));

if (tasks.length !== 30) throw new Error('need 30, got ' + tasks.length);
writeFileSync('tests/fixtures/mcp-eval/tasks.json', JSON.stringify({
  _meta: {
    description: 'plan-2471 tool-choice eval tasks. expectBefore/expectAfter = acceptable FIRST non-help calls; match = required top-level argument values (array value = any of); matchArgs = subset of the parsed JSON string `args`. After-expectations follow plan 2.3 (bundles web_camera/web_macro/web_editor/web_document/web_selection, web_screenshot{mode}, read commands via web_query). web_help before acting is not a hit but counts as helpFirst. Tasks execute-generic, parametric-define and gateway-interface-signal accept the sensible read/discovery first call (widened after the first baseline run showed 0% for every model; the baseline was re-scored, not re-run).',
    count: tasks.length,
  },
  tasks,
}, null, 1) + '\n');
console.log('wrote', tasks.length);
