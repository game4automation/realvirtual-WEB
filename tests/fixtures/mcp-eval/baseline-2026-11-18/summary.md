# MCP tool-choice eval (before)

- Snapshot: `E:\realvirtual6\game4automation\realvirtual\Assets\realvirtual-WebViewer~\tests\fixtures\mcp-eval\tools-before.json` - 88 tools, 80006 bytes (~20002 tokens), sha256 `1518c36c1cd183d767c55161ab72bdd6dac98bc8653004af8a3aaba7a98451cd`
- Claude CLI: 2.1.302 (Claude Code); tool search: ENABLE_TOOL_SEARCH=false; models: sonnet=claude-sonnet-5-5, haiku=claude-haiku-5-5
- Tasks: 30; runs per task/model: 3; max tool results per run: 3; wall: 0s; finished 2026-11-18T16:34:04.260Z

## Per model

| model | n | errors | first-tool hit (mean +- sd over runs) | any-call hit | schema-valid | help first | no call | mean calls | mean first-turn input tokens | mean cost USD |
|---|---|---|---|---|---|---|---|---|---|---|
| sonnet | 90 | 0 | 95.6% +- 1.6% | 100.0% | 100.0% | 1.1% | 0.0% | 1.39 | 31716 | 0.0132 |
| haiku | 90 | 0 | 63.3% +- 0.0% | 96.7% | 100.0% | 3.3% | 0.0% | 2.74 | 31737 | 0.0017 |

## Per task (first-tool hit rate)

| task | sonnet | haiku | first tools seen |
|---|---|---|---|
| cam-focus | 100.0% | 33.3% | web_camera_focus, web_node_bounds, web_node_find |
| cam-orbit | 100.0% | 100.0% | web_camera_orbit |
| cam-view-top | 100.0% | 66.7% | web_camera_view, web_commands |
| cam-get-pose | 100.0% | 100.0% | web_camera_get |
| cam-fly | 100.0% | 100.0% | web_camera_fly |
| comp-get-all | 100.0% | 0.0% | web_component_get_all, web_node_tree |
| comp-list-sensors | 100.0% | 100.0% | web_component_list |
| comp-get-drive | 100.0% | 66.7% | web_component_get, web_component_get_all |
| signal-list-viewer | 100.0% | 0.0% | web_signal_list, signal_list |
| node-find | 100.0% | 100.0% | web_node_find |
| node-tree | 100.0% | 100.0% | web_node_tree |
| node-bounds | 100.0% | 100.0% | web_node_bounds |
| check-gap | 100.0% | 0.0% | web_check_gap, web_node_find |
| measure-distance | 100.0% | 0.0% | web_measure, web_node_bounds, web_check_gap |
| errors | 100.0% | 100.0% | web_errors |
| logs | 100.0% | 100.0% | web_logs |
| screenshot | 100.0% | 100.0% | web_screenshot, web_eye |
| sweep | 100.0% | 66.7% | web_view_sweep, web_node_find |
| selection-set | 100.0% | 100.0% | web_select |
| macro-record | 100.0% | 100.0% | web_macro_record_start |
| macro-replay | 100.0% | 100.0% | web_macro_replay |
| editor-open | 66.7% | 0.0% | web_editor_open, web_document_open |
| macro-status | 100.0% | 100.0% | web_macro_status |
| editor-save | 100.0% | 0.0% | web_editor_save, web_describe, web_editor_status |
| editor-status | 100.0% | 0.0% | web_editor_status, web_describe |
| project-list | 100.0% | 100.0% | web_project_list |
| document-open | 100.0% | 0.0% | web_document_open, web_document_list |
| execute-generic | 100.0% | 66.7% | web_component_get, interface_signal_list |
| parametric-define | 0.0% | 0.0% | web_node_tree, web_node_find |
| gateway-interface-signal | 100.0% | 100.0% | interface_signal_list |

Tasks with 0% hit on every model: parametric-define
