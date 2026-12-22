# Simulation from a specification

Turn a specification and an offer (a text, a PDF you have read, a quote) into a saved, running
discrete-event model that answers the question of the offer, using only the commands of realvirtual WEB.
The result is a normal model: saved in a project, parametrisable, ready to be connected to a controller.
Served verbatim by `web_help("simulate")`. Read `web_help("layout")`, `web_help("des")` and
`web_help("concept")` for the details of the single steps; `web_help("parametric")` when a part is missing.

> Dotted names like `layout.place` are registry commands: run them with `web_execute(command="<id>", args={…})`
> or bundle several in `web_batch`; read-only ones with `web_query`. `web_commands(query)` lists ids and arguments.

**Consent and control.** The specification and the offer go to a cloud model only with the customer's
consent. Never upload customer CAD. With AI control switched off in the tab there are no commands at all:
ask the user to switch it on in that tab (Settings, AI, AI control) and do not retry.

## Preconditions

- **A writable project.** A fresh agent tab has none: `document.create` answers "There is no writable
  project…". Ask the user to link a project folder in the tab first. Without it nothing can be saved and
  the requirements sheet is lost.
- **A current viewer.** Use a tab that is callable for several tabs (`web_tab_list` shows `callable` and
  `multiTab`). If a call answers `TAB_NOT_CALLABLE`, the tab is too old: load the viewer from the current
  development or product address and switch AI control on there.
- **Several tabs open:** pass `tab` with EVERY call. The default tab may belong to someone else.
- **Foreign unsaved changes:** never save or discard changes you did not make. Ask the user.

## The chain

1. **Read the specification.** Write the requirements sheet (below) first. Every number gets a source.
2. **Build the layout.** `document.create {name}` for an empty model, then `layout.place`, `layout.snapSuggest`,
   `layout.snapAttach {targetSnapName}`, `layout.snapList`, `layout.setParams`, `layout.list`, `layout.move`.
   Look in the library first: `library.catalogList`, `library.catalogDescribe`. Put parts on a conveyor with
   `onto`. Details: `web_help("layout")`.
3. **Model the flow.** `workspace.setMode {"mode":"des"}`, then `des.components` (what the simulation sees),
   `des.setEnd`, `des.seed.set`, `des.run` (run to a time, time series + `des.stats` in one call), `des.fastForward`, `des.step`, `des.stats`, `des.bottleneck`, `des.status`,
   `des.events`, and `diagnose` when the numbers look wrong. Details: `web_help("des")`.
4. **Ask the question as an experiment.** `experiment.window {open:true}`, `experiment.column.create {name}` per
   variant, `experiment.value.set` per changed value, `experiment.kpi.add` for the measures,
   `experiment.settings.set {endTime, statResetTime}`, `experiment.column.set {column, replicationCount}`,
   `experiment.sync`, `experiment.run {scope:"all"}`, `experiment.results`, `experiment.list`. Read
   `web_help("experiments")` for the arguments. Experiments are a commercial feature: without them stay with
   `des.stats` and `des.bottleneck`.
5. **Save, reopen, check.** `web_document_save`, then reopen the document with `web_document_open` and check that
   layout, the DES wiring, the note and the experiment results are still there. Run the experiment last: after
   a save the columns show as `stale`.

## Rules

- **S1 Standard first.** For every element of the specification look at `library.catalogList` and the component
  list first. Build a part yourself only if the requirements sheet records the failed search (what you searched,
  no hit).
- **S2 Fill gaps in our own forms.** Geometry as a parametric family (`web_help("parametric")`) or a primitive
  (`web_help("concept")`), behaviour as an existing component or a script (`web_help("scripting")`), signs as a
  decal material, labels as `WebLabel`. Never loose bodies without a family, never code outside these forms.
- **S3 Disclose assumptions.** Every number you derive or add (cycle time, buffer size, availability) is in the
  requirements sheet with its source: the specification (page or section), the offer, or "assumption of the agent".
- **S4 Report a gap, do not bypass it.** If a building block is missing, model the closest approximation, write it
  under "Approximations and gaps" and tell the user.
- **S5 The result lives in our tools.** Put the question of the offer into the experiment manager (variants as
  columns, measures as KPIs) and point to it. Write no report of your own. When you quote numbers in the chat, say
  whether they come from the DES run or from the continuous run.

## The requirements sheet

One Markdown note, at most 4000 characters, stored with `knowledge.set {path, markdown}` and read back with
`knowledge.get` and `knowledge.list`. Attach it to a NODE of the model (for example the main machine or a
placement), not to the document root: there `knowledge.set` answers `noop` and the note is gone after saving.
Fixed outline:

1. Question (what the offer wants to know)
2. Material flow
3. Stations with times
4. Buffers
5. Quantities
6. Operating time
7. Variants
8. Assumptions
9. Approximations and gaps

Each number carries its source (specification section, offer, or "assumption of the agent").

## Known limits today (state 2026-11)

These were measured on a real run. Work around them as shown and list each one that matters under
"Approximations and gaps". Later releases remove them, then this list shrinks.

- **Arrival rate on the Source, never on a conveyor.** Interval mode (`AutomaticGeneration=false`, `Interval` in s,
  optional `ArrivalDistribution`) sets the rate and acts at once; never slow a conveyor down instead. Build rules,
  workflow and how to read the statistics: `web_help("des")`.
- **After `layout.move`, reload.** The DES wiring keeps the old connections until the part is placed again or the
  document is reopened.
- **Connect everything by snap.** A sink set by coordinate must overlap the end piece of the line, otherwise the
  last conveyor is wired back to its predecessor and the sink stays unconnected. Always prefer
  `layout.snapAttach` with `targetSnapName`; without it the answer is "Ambiguous — pass targetSnapName".
- **Autosave writes test values.** A value you set for a single test run is saved with the next autosave. Reset the
  value, then save; reopening does not restore it.
- **Results go stale on save.** After every save the experiment columns are `stale`: run last, do not save after.
- **`Drive.TargetSpeed` is not a variant value.** `experiment.value.set` refuses it. Vary a value the component
  accepts (for example the source), or run the speed variant as a single DES run and say so.
- **`layout.setParams` clamps silently.** A value above the maximum of the family is cut to the maximum with
  status `applied`. Read the value back with `layout.list`.
- **No waiting-time measure.** `experiment.kpi.add` offers utilization, blocked, empty and the like, but no
  waiting time before a block. Record it as a gap.
- **Never send save and reopen in parallel.** Wait for the result of the save, check it, then reopen.

## Completion checklist

- The model is saved and was reopened; layout and DES wiring are intact.
- The run shows throughput above zero (`des.stats`), and `diagnose` reports no deadlock or stall.
- An experiment exists with at least one variant column and two measures, and its columns are not `stale`.
- The requirements sheet holds the outline above, every number has a source, and every approximation and gap
  from this guide that applies is written down.
