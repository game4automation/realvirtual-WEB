# Customer extension example

Copy this folder as `extensions/` beside `projects/` in a customer workspace
(beside `realvirtual-web/`), or as `./extensions` in a public checkout. Keep the
`@rv/` imports: they resolve to the viewer's `src/` in either layout. No separate
dependency tree is needed. `RV_EXTENSIONS_DIR` is relative to the Vite root.

The example shows:

- `index.ts`: import-time component registration and an array of plugin factories.
- `example-plugin.ts`: one button in the floating toolbar's `view` group. Clicking
  reveals a snapshot of connection status through `PluginContext`. This is UI-local
  state, not a customer command. It needs no model scan and owns no model resources;
  activation, deactivation and disposal keep cleanup idempotent.
- `example-component.ts`: an authorable live `ExampleExtensionComponent` with
  `Length` (100 mm), `IsActive` (true), and one optional boolean `Enabled` signal
  slot (null until wired). It demonstrates schema, factory and second-pass registry
  registration; it does not drive simulation. The boolean slot needs no unit conversion.

Use the workspace's usual development workflow. The button appears across projects;
Add Component offers the example type. Changes in `extensions/` cause a controlled
full reload. Use the workspace typecheck after a viewer update; Vite compilation
does not check types. See [Customer extensions](../../doc-extending-webviewer.md#customer-extensions-plan-2329)
for lifecycle, channel, API stability and licence rules.

Every customer workspace is wired for this folder without a separate activation;
delivery never seeds or touches it. In the shared commercial repository, keep it in
your own Git repository or untracked. Hosted links use the private-tree source
selected by the customer register instead.
