# Inspector UI rules (realvirtual WEB)

These rules keep the Property Inspector one piece. They are enforced by tests,
not by taste: a new local colour, font size, pixel column, `type="number"` input
or German UI string in an inspector file makes `npm run test:all` fail. Since
plan-2698 the same lint rule covers every UI file (`src/**/*.tsx`, §7): the
inspector is the part that is already clean, the rest of the UI carries a frozen
baseline that only shrinks.

The brand and the full visual system ("The Glass Control Room": glass tiers,
Instrument Blue, tabular figures) live in the private sibling
`../realvirtual-WebViewer-Private~/DESIGN.md`. Without it, the code is the
authority: `src/core/hmi/theme.ts` and `src/core/hmi/shared-sx.ts`. This file
covers the inspector only.

## 1. Build inspector UI from the shared building blocks

| Block | File | Use it for |
|-------|------|------------|
| `InspectorRow` | `src/core/hmi/rv-inspector-row.tsx` | Every label → value row: editable field, read-only value, status pill, message. Props: `dot` (override/state gutter), `trailing` (icon button right of the field), `labelTitle` (tooltip), `labelColor`, `fullWidthField` (composite editors only). |
| `InspectorSubheader` | `src/core/hmi/rv-inspector-blocks.tsx` | The one group heading inside a component section (micro size, uppercase, Ink Low). `accent` tints it for a state band (Runtime Status, Transform). |
| `InspectorActionRow` | `src/core/hmi/rv-inspector-blocks.tsx` | Buttons. A pure layout wrapper: the buttons start on the value column. Keep your existing buttons inside it (`CommandActionButton` keeps its command logic); style new ones with `inspectorActionButtonSx`. |
| `DetailsDisclosure` | `src/core/hmi/rv-inspector-blocks.tsx` | Collapsed technical details with an optional summary. Use `summaryWrap` for a second row starting at the label, and `trailing` for independent chips or actions. |
| `AddActionButton` | `src/core/hmi/rv-add-action-button.tsx` | Every add of a collection (Add Component, Add interface, Add path …): outlined, accent colour, plus icon, centred over the full width. See "Add actions" below. |

**Section content.** Use `sectionContentRegistry` for content belonging to the whole component that needs the section width, such as explanatory text plus action buttons. Content loads only when expanded and receives the section's read-only state and edit callback. Single fields use field renderers instead.

A custom field renderer (`fieldRendererRegistry`) renders its rows with these
blocks too — never its own flex rows with hand-made label widths.

`FieldMessage` (`rv-inspector-hint.tsx`) shows non-blocking warning or info feedback
under a field, aligned with the value column. Its optional `action` adds a link button after the message. It replaces `InspectorRow` with an
empty label for these messages. Blocking refusals keep their row alert.

`HintIcon` (`rv-inspector-hint-icon.tsx`, its own module so it stays off the startup path) puts contextual help beside the relevant label, available
on hover and keyboard focus. Use it for help text that previously sat between
rows; do not add it to every field or use it for errors or live status.

`InspectorEmptyState` (`rv-inspector-empty-state.tsx`) presents an empty inspector
section and its optional action. Use it when there is no content, not for field
validation or a runtime status.

The Advanced block contains schema fields marked `advanced: true`. It comes last
and starts collapsed. Do not hide ordinary fields or runtime status there.

The header summary gives a compact overview while a component section is collapsed.
Keep it concise; detailed values and editing controls belong in the section body.

### Component actions: section menu and segmented actions (plan-514)

Two more blocks in `src/core/hmi/rv-inspector-blocks.tsx` draw the actions a
plugin registers with `componentActionRegistry`. The section picks them from
the action's `placement`, `danger` and `group` fields — you do not render them
yourself.

| Block | Use it for |
|-------|------------|
| `InspectorSectionMenu` ("Section menu") | The ⋮ button in a section header. **Component management only**: Replace…, Re-import…, Remove (`placement: 'menu'`). Normal items first, then a divider, destructive items (`danger: true`) last and in the theme's error red. The button carries `aria-haspopup="menu"` and `aria-label="<Type> actions"`; Escape returns focus to it (MUI's own focus return — never override it). No visible menu action → no ⋮ button. No confirmation dialog: a removal is undone with Undo. |
| `segmentActions` + `inspectorSegmentedGroupSx` ("Segmented actions") | Consecutive body actions sharing a `group` render as ONE control on the value column: equal-width segments, joined borders, text only (Jog − \| Stop \| Jog +). A segment group is a set of **commands**; a toggle that picks one of several states stays a `ToggleButtonGroup` (`compactToggleGroupSx`). It never wraps and never overflows a 320 px inspector — `tests/browser/inspector-action-layout.browser.test.tsx`. |

Operations (Jog, Stop, Toggle) are body buttons; component management never is.
Removing a single entry of a list FIELD (e.g. a roller of `RibbonPath.Rollers`,
`ReorderableList`) is a field edit, not component management, and stays in the body.

### Add actions (R-ADD, plan-2701)

Every add looks like **Add Component**: `AddActionButton` — an outlined button in the
accent colour (Instrument Blue) with the plus icon, in its own row, **centred over the
full width**. It is a visible frame, never a borderless text or icon button. Where it
goes:

| Form | When | How |
|------|------|-----|
| (a) End of the list | A collection with few entries (inspector lists, bridges, topics, libraries, connections) | `<AddActionButton label="Add …" />` right after the last entry. |
| (b) Footer | The main collection of a scrolling panel (CONNECT interfaces, documents of the Project Browser) | In the `footer` of `LeftPanel` / `FloatingPanel`; stays visible while the list scrolls. At most one add per footer, the collection the panel belongs to, in its own row above other footer content (CONNECT: "Log"). Sub-collections inside the panel (signals, Sparkplug groups, bridges) take (a). |
| (c) Empty state | The collection is empty | The same button with `variant="primary"` (filled) — no second button. Several ways (Import SEW, Browse, Add signal) are ONE button with a menu, the most common way first. `InspectorEmptyState` does this for inspector sections. |
| (d) Menu | Adding relative to an object: child of a node, entry in a specific folder, target before/after a target | Context, hover or ⋮ menu. Never the only way to a collection. The section ⋮ stays component management; an add does not live there. |
| (e) Exceptions | Confirming a form ("Add" beside its input), the primary action of a dialog ("Add to signals (n)"), creator palettes, the shopping cart | Keep their form; each has an entry with its reason in `tests/fixtures/add-affordance-exceptions.json`. |

Rules for the button:

- Label "Add <noun>", with "…" when a dialog or menu follows ("Add bridge…", "New…" for
  the creators of a folder). English, like all UI text.
- An add that changes the model is a **view of its command** (`command={{ id, args }}`,
  ui-surfaces 8, commands-mcp 2): enablement, the refusal tooltip and the data attributes
  come from the command. An add that opens a dialog or menu takes `onClick`; the dialog
  runs the command. A place whose click writes the model without a registry command is
  not converted but listed as "command missing" until the command exists.
- A menu opener passes `menuOpen` (`aria-haspopup="menu"`, `aria-expanded`, the active
  tint while open); MUI returns the focus to the button on Escape.
- `ref` reaches the real `<button>` (focus return after removing the last entry).
- `align="start"` renders the button inline without its row, for a toolbar-like spot.
- Desktop height 24 px (`inspectorActionButtonSx`); on a coarse pointer the theme's 44 px
  minimum applies and the row grows with it.

**Centred is the one exception to the value column below.** Add buttons are centred over
the full width; every other action button (Jog, Measure, Trust & start …) stays on the
value column in `InspectorActionRow`, which is unchanged.

The rule is enforced by `tests/add-affordance.node.test.ts` (scanner
`scripts/lib/add-affordance-scan.mjs`): an add icon outside the building block, or a
button-like element whose text, `label` or `title` starts with "Add ", "New " or "+ ",
fails unless the exception list names it with a reason. Menu entries are form (d) and
stay silent. The list only shrinks.

## 2. One value column

The value column of `InspectorRow` is the only vertical edge in the inspector.
Rows, action buttons, single-line disclosure summaries and messages start there — except
add buttons, which are centred (R-ADD above). Do not
invent a label width (`minWidth: 72`, `width: '42%'`, `pl: '80px'`): the grid
(`inspectorGridColumns()`) owns the columns.

The inspector root sets `--rv-inspector-label-col` from `INSPECTOR_LABEL_COL`
(112 px at 320 px panel width), clamped by `INSPECTOR_LABEL_COL_MIN` (96 px)
and `INSPECTOR_LABEL_COL_MAX` (160 px) in `layout-constants.ts`. Nested rows
share this edge; outside the inspector the grid retains its fallback.

| Editor | Declared field | Behaviour |
|--------|----------------|-----------|
| `MultilineStringEditor` | `type: 'string', format: 'multiline'` | Wraps and grows from two rows without a maximum. Enter inserts a line break. Blur or Ctrl/Cmd+Enter commits a valid change. Escape discards a pending edit. |

Non-blocking field feedback uses `FieldMessage`; contextual help uses `HintIcon`.
A blocking error can remain an `InspectorRow` with an empty label and the text in the value column; it wraps, it never scrolls the
inspector sideways.

## 3. Design values — import, never re-declare

From `src/core/hmi/shared-sx.ts`:

- Text: `INK_HIGH` (values), `INK_MID` (descriptions, messages), `INK_LOW`
  (labels, hints, units, subheaders).
- Lines and fields: `DIVIDER`, `ROW_HOVER`, `FIELD_BG`, `FIELD_BORDER`,
  `FIELD_BORDER_HOVER`, `inspectorInputSx`.
- Accents: `ACCENT`, `SUCCESS`, `WARN`, `ERROR` (the theme palette is built from
  them). State colours of a component come from that component's own table
  (e.g. `FMU_STATE_COLORS`).
- Semantic colours (plan-514):

  | Token | Value | Use |
  |-------|-------|-----|
  | `LINK` | `#64b5f6` | Interactive references: node links in Knowledge / Metadata, instruction targets, the Transform band, the detached inspector title |
  | `WARN_LIGHT` | `#ffb74d` | A lightened warning: hover of a warning control, "Live-controlled" |
  | `OCCUPIED` | `#e8b04a` | A sensor sees an MU, a snap port is paired — its own semantic, not a warning |
  | `LIVE` | `#4dd0e1` | A behaviour's runtime state while it runs |
  | `NEUTRAL` | `#808080` | Unbound / unknown state |
  | `ON_ACCENT` | `#ffffff` | Text and icons on a filled accent surface |

  A translucent tint of a token is written as a hex-alpha suffix on the token
  (`` `${ACCENT}2e` ``), never as a new `rgba()` literal.
- Type scale: `FS.micro` 10, `FS.label` 11, `FS.body` 12, `FS.title` 14 — no
  other sizes. Icons: `ICON_SIZE.*`. Measurements: spread `NUMERIC_SX` (`fontVariantNumeric: 'tabular-nums'`)
  in proportional text. Inputs and free text stay proportional. Only code, JSON,
  ids and hashes use `CODE_SX`. No local `fontFamily` in the typography scope.
- The type scale is a set of CSS variables (plan-2700, `src/core/hmi/design-tokens.ts`):
  `FS.<step>` is `var(--rv-fs-<step>, <px>px)` and goes into `sx`/`style` `fontSize`
  as it is; code that needs the number uses `FS_PX`. The MUI variants `body1`,
  `body2`, `subtitle2`, `caption`, `button` and Button small/large read
  `--rv-mui-<size>` with MUI's own `rem` value as fallback (the numeric base
  `typography.fontSize: 13` stays). Defaults sit on `:root` (MuiCssBaseline) and
  equal today's sizes, so nothing changes until a dev-server preview sets a
  variable. FS (px) and MUI (rem) never share a variable. Colours stay JS constants.
- `INK_LOW` is white at alpha 0.55; contrast is at least 4.5:1 against
  `INSPECTOR_CONTRAST_SURFACE` (`#373737`), calculated by `whiteInkContrast`.
  Remaining HMI typography is tracked in `tests/fixtures/inspector-editor-inventory.json`.

## 4. Numbers

- Inputs are `NumberEditor` / `DragNumberField`: a text input with
  `inputMode="decimal"`, never `type="number"`.
- Comma and dot are both decimal separators (`9,81` is 9.81); there are no
  thousands separators (`1.000,5` is invalid, the field turns red and blur
  restores the last valid value). Parse with `parseDecimal`
  (`src/core/hmi/rv-number-format.ts`).
- Display is always a dot. Read-only values go through `formatDecimal` (trims
  float noise); an editable draft stays `String(value)` so an untouched field
  never commits a rounded value.
- Units are written with superscripts: `m/s²`, `m²`, `m³` (`formatUnit`).

## 5. Where things go

- A component's runtime state belongs in its section header (the header value
  of `getPrimaryDisplayValue`, coloured by `getSignalHeaderColor`) — not as a
  second headline inside the section.
- An override is the row's `dot` (click = reset), not a chip or a button.
- The dot gutter is 0 px in a section without overrides (`InspectorGutter`). A dot given anyway sits inline before the label.
- String fields fill the value column (`wideField`). Numbers and enums keep `INSPECTOR_SCALAR_MAX`.
- Technical metadata goes into a collapsed `DetailsDisclosure`.
- Configuration fields first, then runtime, then parameters, then details.
- Anything that opens as a window from the inspector follows the window rules
  (contract `ui-surfaces` W1-W12, plan-2578; the shells are described in the
  Private `DESIGN.md`, "Windows"): a detail view is a context window
  (`FloatingPanel` with a fixed `panelId`, registered with `registerWindow`,
  its section action is the toggle — a second press closes it); a question
  that must be answered is an `RvDialog` with the X "Close" = Cancel. Nothing
  opens on hover; a section action never opens a hand-built `position: fixed`
  paper.

## 6. Language

The UI is English. `tests/ui-language.node.test.ts` scans every string literal
and JSX text under `src/` for German. Old texts outside the inspector are frozen
in `tests/fixtures/ui-language-allowlist.json`; that list only shrinks.

## 7. The guardrails and their baseline

- ESLint rule `rv/hmi-design` (`eslint.config.js`, `HMI_DESIGN_SCOPE`): no hex /
  `rgba()` literals, no numeric `fontSize`, no `'NNpx'` or percentage columns,
  no `type="number"`. Since plan-2698 the scope is the **whole UI**: every
  `src/**/*.tsx`, except the named ignores (`HMI_DESIGN_IGNORES`: the design
  values themselves and `src/private-stubs/**`). Later config blocks (typography,
  shared blocks) add their restrictions **on top of** the design restrictions,
  never instead of them. Enforced by `tests/hmi-design-lint.node.test.ts`, which
  runs in `npm run test:node` and therefore `npm run test:all` (`npm test` alone
  does not run it); it also checks that every `src/**/*.tsx` carries the rule.
- The violations that existed when the scope grew are frozen per file in
  `eslint-suppressions.json` (one-time bootstrap of plan-2698, approved by the
  user). A file above its frozen count is red with all its findings. The
  inspector files (`HMI_INSPECTOR_SCOPE`, plan-510/514) are clean and may
  **never** get an entry; no entry may point outside this repo.
- The baseline **only shrinks**: fix violations in a file you touch, then run
  `npm run lint:prune` and lower `SUPPRESSION_CEILING` in the test to the new
  measurement. The test reports a stale entry until you do.
- The Private UI follows the same rule with **its own** gate and baseline in the
  Private repo (see the Private `DESIGN.md`); this repo never lists Private
  files. Its prune is a script there, the semantics are the same.
- **Never** regenerate the baseline (`npm run lint:baseline` is the one-time
  bootstrap), never add an entry, never raise `SUPPRESSION_CEILING` or
  `ALLOWLIST_CEILING` — not without the user's explicit approval. Fix the code
  instead.

## 8. Reference page

`?rvDev=inspector-gallery` on the dev server (`npm run dev`) shows every block
in every state (long label, override dot, error row, disabled action, open and
closed disclosure, number field with unit and range, the add button as outline,
primary, disabled and open menu opener, a segmented action group
with and without a disabled segment, and the open section menu with its danger
item). The 280 px and 520 px examples show a collapsed gutter with an inline
dot, a wide string, a growing multiline comment, a disclosure with a trailing
chip and wrapped summary, and a field message with an action. It is development-only
and never part of a production build.
