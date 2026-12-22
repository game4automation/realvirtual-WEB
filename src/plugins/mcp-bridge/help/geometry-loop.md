# Blueprint geometry loop

Read `web_help("parametric")` for the complete v1 blueprint contract, decision table,
privacy rule and tested Europalette, Karton and Leuchttaster recipes. Their recipe
blocks use the draft/report/mosaic/accept loop below.

For new families, write Three rule code returning `{ scene, components? }` as
shown in `web_help("parametric")`. Draft defaults new families to Three; existing
families retain their stored runtime, including Sandbox when the field is absent.

Use the asset editor with simulation stopped. Discover `editor.parametricDraft`,
`parametric.draftReport` and `editor.parametricAccept` with `web_commands`.
Blueprint generation requires the commercial `parametric-blueprint` feature;
community builds answer unavailable. Existing parametric tools remain available.

1. **Draft:** `web_execute("editor.parametricDraft", {address, definition})` creates
   or replaces a transient definition preview. Use a family node ADDRESS (`#id`,
   or its occurrence address), never a saved display path. The result contains
   `draftId`, revision, summary, checks and complete `acceptArgs`. The document,
   undo history and macro remain unchanged.
2. **Report:** `web_query("parametric.draftReport", {draftId})` measures the
   executed result: named parts, roles, materials, counts, bounds, pivots, area,
   closed-mesh volume and problems. Check these against the requested dimensions.
3. **Mosaic:** `web_eye({draftId})` returns ONE isolated image containing labelled
   orthographic iso, front, top, side, rear and bottom views. `web_screenshot`
   also accepts `draftId`. Only the draft is rendered, with neutral lighting and
   background; the live scene, navigation camera and selection are untouched.
   `size` on web_eye sets mosaic height (bounded 256..2048, default 1024).
   Live-view channels/crop/grouping options are overridden. `savePath` on web_eye
   optionally saves the mosaic as PNG into the open writable project.
4. **Correct:** repeat Draft with the same address and corrected definition or
   values, then repeat Report and Mosaic. Aim for max 3 rounds; revision four and
   later add `correction-rounds-exceeded`, a warning to finish or discard, never
   a refusal. Each replacement invalidates the previous draftId. A target change
   drops the previous draft and resets the round count. A draft expires when its
   base changes (parts under `_Parts`, saved definition, materials, or removal of
   the family), not when unrelated content elsewhere in the document changes.
5. **Accept:** `{draftId}` alone is enough:
   `web_execute("editor.parametricAccept", {draftId})`. You may also pass the latest
   returned `acceptArgs` unchanged. Accept stores the
   complete durable ParametricComponent definition (Code, Params, Values,
   declared Materials bindings and other definition fields), regenerates it as
   ONE undo step and releases the draft. It stores no synthetic preview chunks.
   Its macro line holds the complete definition, family ADDRESS and expected
   generated IDs; draftId is validated live and removed from the recorded line,
   allowing replay after reload without a draft.

`editor.parametricDraft {address, codePath:"<project-relative file>"}` reads rule
code from one UTF-8 file in the open project, max 256 KB. Do not combine it with
`definition.Code`. Its response does not echo the code and its `acceptArgs` is
only `{draftId}`; accept with that ID. Inline Code keeps the complete `acceptArgs`.

To discard: `web_execute("editor.parametricDraft", {address, discard:true})`.
This releases preview and geometry resources, resets rounds, and changes no
document/history/macro. Accept, model clear, document switch and mode change also
cancel drafts. Unknown, replaced or context-stale IDs return a clear error.

Blueprint geometry uses **millimetres, Y up, family-local coordinates**.
The executor converts geometry once to glTF metres. The mosaic views the
executed result with Y up; it applies no SolidCraft Z-up conversion. The older
base-part workflow in `web_help("parametric")` has its own input-frame contract.
Declare material bindings as `Materials:[{Name, ContentHash}]`, using actual
library content hashes. A new undeclared name warns and is bound to the executed
default material; inspect the returned acceptArgs and report before accepting.
Declared names resolve before assembly: embedded document materials win, followed
by exact palette names (custom presets before built-ins). Parts and Lamp use their
actual colour/PBR/maps; absent resources use the neutral default with
`parametric-material-undeclared`. Draft returns their actual ContentHash bindings.
Accept embeds the materials/images through ordinary GLB export, so regeneration
with an empty cache needs no library entry. Library changes do not replace embedded
resources. To refresh explicitly, run `editor.parametricDraft` with
`{address, refreshMaterials:true}`, review its new bindings and Accept. Corrections
without that flag keep the preceding draft's embedded resources.
Generator consent is checked against the original family before execution:
foreign code needs the user's existing consent flow; never bypass that flow.

## Worked example: existing families / Sandbox blueprint block

Create an empty family node with `editor.createEmpty` and use its returned
`address`. Substitute that real address for `#family-id`.
No imported base parts or external CAD tool are needed.

```js
// web_execute("editor.parametricDraft", args)
const args = {
  address: "#family-id",
  definition: {
    ApiVersion: 1,
    Runtime: "Sandbox",
    Params: [{Name:"H", Type:"number", Unit:"mm", Default:40}],
    Values: {H:40},
    Materials: [], // this example uses the default material
    Code: "function generate(v){return {blueprint:{version:1,parts:[{name:'Body',positionMm:[0,0,0]}],ops:[{op:'box',into:'Body',dimsMm:{x:20,y:v.H,z:60}}]}};}"
  }
};
```

Read the returned draftId with `parametric.draftReport`: expect 12 triangles and
48,000 mm³ for the closed 20 × 40 × 60 mm box. Inspect `web_eye({draftId})`.
For a correction, Draft the same address with `definition:{Values:{H:50}}`;
other definition fields are inherited from the current draft. Report and inspect
the new ID (volume 60,000 mm³), then Accept its returned `acceptArgs`.
