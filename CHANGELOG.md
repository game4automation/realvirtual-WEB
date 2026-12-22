# realvirtual WEB — Changelog

User-facing release notes of realvirtual WEB, newest release first. Published on
`https://realvirtual.io/doc/web/release-notes/` by `Documentation/web` (`npm run sync:release-notes`).
Maintained by `/release-web`; the contract is described in `Documentation/web/README.md`.

## Unreleased

**New**
- **Change robot** - Change robot… in the robot hover menu opens the library selector of the robot's socket. Buttons and agents use the same command.
- **Action panel** - A movable app action window that stays open, with large buttons. They arrange in a row or a column by the panel's shape or by a title-bar switch.

**Improved**
- **Replacing a robot** - Paths are solved again with the default path policy: preferred start pose, then the same arm configuration. The old robot's joint values are no longer used as a start.
- **Replacing a part in a socket** - Works for your own and placed sockets in a writable editor document, as one undo step.
- **Robots with 3 to 7 axes** - RobotIK solves serial chains with 3 to 7 axes, such as 7-axis arms and delta robots with Cartesian inputs, with the numerical solver; 6-axis arms keep the analytic solver.
- **Breaking: Robotics** - For virtual PLC robots, select the robot under **Kinematics**, remove **Axes** entries and **MotionAxis** children, and set joint limits on each drive. External controllers use **Drive_FollowPosition** without a **MotionGroup**. Keep **IKTarget** and **MotionTarget** on separate nodes. Generating ST converts the path points and clears the path in one undo step.
- **Breaking: Robotics commands** - Use full node paths or addresses in robot commands. Errors list candidates with both. Replace `ik.target.bindToSt` with `ik.target.setPlcName` for PLC points. Rebind missing web references by address and use `ik.target.setGrip` for grip actions.
- **Robot paths keep their arm configuration** - New path points follow the arm configuration of the previous point, and edited points keep their own, so taught paths no longer switch configuration or flip the wrist on the way. Without a home position the first point starts in the preferred pose (shoulder front, elbow up), and rigging a robot or creating a path fills empty home joints on your own robots.
- **Robot toolbar Home shortcut** - Home in the robot toolbar now uses O, because H toggles the HMI. Toolbar keys ignore Shift and open dialogs.

**Fixed**
- **KUKA KRL export** - HOME uses `PTP XHOME`. With HOME off, a first linear move is refused. Tool and base numbers start at 1.
- **SEW MOVI-C export** - `WAIT_TIME` now uses whole milliseconds.
- **ABB RAPID export** - A verified TCP matching the targets replaces `tool0` with `rv_tool`. Set the actual load before running. Quaternions are normalized and written with up to six decimal places.
- **FANUC LS export** - Program names and comments respect controller length limits. CONFIG turns default to J1/J4/J6 and count ±180° as ±1. Check the axis profile on the controller.
- **Robot program orientation** - ZYX Euler angles preserve the target rotation at both ±90° poles. Exporters warn about coupled angles in inline frames and converted targets.
- **Arm configuration of robots without shoulder offset** - Robots such as the Fanuc CRX now show the correct arm configuration class.
- **Context menu shortcuts** - Menu entries only react to their exact key combination, so Shift+F and Shift+H no longer trigger Focus or Hide. Hide and Show use the same shortcuts as the toolbar.
- **Keys while a dialog is open** - While a dialog is open, keyboard shortcuts of the layout planner, the context toolbar and the asset editor no longer act on the model behind it.
- **Unsaved work dialog** - Closing the dialog with X, Escape or a click outside now cancels and keeps the draft; only the Restore button restores it.
- **Kinematic and Ungroup from the context menu** - Both act on the objects that were selected when the menu opened. Ungroup supports undo and macros.
- **Signal rename** - The name field and the confirmation are locked while the rename is being applied.

**Internal**
- **App profile layer** - A project entry can export a restricting `appProfile` (pinned workspace mode, hidden UI by id, a positive command allowlist with argument rules, editable component types with domain writes). It follows the document, is released on every way out and leaves the standard product unchanged. It can also replace the Welcome/About window with the project's own start window, show a note ("<action> works in realvirtual") for refused user triggers and make the Inspector read-only. Asset Editor slot entries carry stable `visibilityId`s; `ModeManager.lock` gains an owner-checked `app` source (`unlock(handle)`).
- **Workspace agent files** - Vendor-neutral agent recipes for update, CONNECT setup and appliance setup, Claude commands plus Agent Skills for every adapter, `web_help` adapters for robot, PLC, commissioning tests, operator panel, DES and library, and a `/deploy-server` command with dist.zip packing.
- **URSim release gate (Commercial)** - The UR export check runs against URSim as a release-gate loop with new cases, `UR_IO_UNMAPPED_INPUT` and the blend clamp carried across calls.
- Command `librarySelector.open` (edit class); the CONNECT command class list was regenerated for it and `editor.ungroup`. Start code grew by about 1 KB (action panel, library selector command; bundle budgets unchanged).
- PLC signal inspector after the approved design (Type/Direction switch behind development gate signals.typeSwitch): one-line PLC binding summary per mode, warnings at their field, multi-line comment, no Value row, labels without an empty dot column and string fields across the value column; the switch previews `editor.signalSetType` before one undo step; without the gate Type and Direction stay the 6.11.4 selects.
- Adaptive quality during simulation (development gate visual.adaptiveQuality): the viewer can temporarily turn off reflections and ambient occlusion and cap rendering at 15 fps without changing the saved preset.
- **Editor integration** - Commands for editor test runs and the import dialog; document identity is preserved across editor reloads; two entries removed from the MCP write-tool exception list.
- New command `editor.ungroup` (edit class, macro-recorded); the CONNECT command class list was regenerated. Start code grew by about 3 KB for the parametric variant budget and dialog key handling (accepted, bundle budgets unchanged).

- Path quality checks (development gate robot.pathQuality): `ik.target.solve` accepts an explicit `configuration` and refuses a configuration change across a LIN move; `ik.path.check` reports configuration changes, wrist flips, long axis moves, joint travel and limit reserve.

## 6.11.5 — 2026-12-21

**Fixed**
- **Shared links** - Shared links no longer show an empty strip on the left, and the tool strip no longer slides under the operator panel.

## 6.11.4 — 2026-12-21

**New**
- **Station interaction (Commercial)** - Hover over a part to see its station signals and documentation. Click or tap to keep the display open, then click the display to frame the part. Click-only and always-visible modes are also available. Critical mode follows active WebError messages and stations marked always visible.
- **Station signal displays (Commercial)** - New displays collect signals below a station with model comments, units and optional exclusions. Scroll through longer lists by wheel or touch. Existing rows stay readable and can be converted from Problems with one undo step. Text in a display is left-aligned, and the ⓘ in the title opens the station's documentation and details.
- **Signal properties** - PLC signals now store a display unit and a reserved format. Changing either leaves the value and binding scale unchanged.
- **Physics games and detail physics out of beta** - Kicker pushes a dynamic body along the contact normal or a local axis, ResetZone returns a dynamic body to a target after a delay, KeyBinding turns keyboard keys into PLC input signals, and the game view shows a model full-window as a game. These and Detail physics (MuJoCo, Commercial) are released without the beta label. Try the realvirtual Digital Twin Pinball in the new Physics demo project (Commercial only).
- **Select other** - Right-click a part and choose **Select other** to list every selectable node under the cursor by depth, including hidden ones. Hover shows the part, a click selects it.
- **Back to the gallery from the game view** - A Home button in the game view returns to the demo gallery, which opens in the same app.
- **Share a model with its placed parts (beta)** - "Share this model" shares a document with its placements as one package. The receiver opens it from the package; save, copy, export and re-share are locked.
- **Named tool TCPs** - A robot tool can offer several named tips, for example the jaws of a gripper and a screwdriver on the same tool. Choose the start tip per robot on the tool socket. At standstill, switch the active tip in the Inspector, from Structured Text (`MC_SetToolTcp`, `MC_ReadToolTcp`) or by AI clients (`ik.robot.selectTcp`).

**Improved**
- **Breaking: robot motion groups** - A robot MotionGroup now exists only in its derived form, with joint limits taken from the drives. A group built from an Axes list or MotionAxis children, and an IKTarget and a MotionTarget on the same node, are deploy errors.
- **Signal captions and units** — Badges, pickers, slots, metadata rows and Collect displays use the model comment, then PLC comment, FMU description, node name and finally symbol. Explicit labels still win. Collect replaces underscores with spaces only in the node name. Display units prefer model units over FMU units. Signal search matches both comments and the controller address. Operator panel and PLC editor hovers show both comments.
- **Signal queries** — `web_signal_status` always returns `label` and includes available `modelComment` and `plcComment`. Optional `comment` prefers model text. `signal.sourcesList` also searches PLC comments and addresses. `signal.bindingsList` reports only the target model comment.
- **Existing projects** — Problems identifies mapped signals, legacy S7 symbols and opportunities to move addresses or adopt PLC comments. Opening a project preserves its signal names, bindings and comments.
- **Signal comments** — Preview moving legacy address prefixes to CONNECT or copying PLC descriptions into empty model comments. Both actions support undo. New model comments reject leading controller addresses. Automap only treats `address · text` as an address-bearing comment.
- **FMU comments** — New FMU bindings leave PLC comments empty. Runtime instructions use the model comment first, then the PLC comment, and retain legacy FMU instructions.
- **Signal metadata** — Model comments take precedence over PLC comments in runtime metadata, MCP status and operator-panel data. Empty comments are omitted. FMU descriptions and variable details are available separately from comments. Display units leave physical conversion units unchanged.
- **CONNECT outage behaviour** — CONNECT keeps the last known addresses and comments during an outage and drops them when the active context changes or an empty configuration is confirmed. An enabled source takes precedence over a disabled one. Activity follows the selected interface and topic even when several interfaces share a type.
- **Signal symbols in the Inspector** — Compare the current PLC binding with the last browse of each interface and choose a controller symbol in the rename preview. Duplicate symbols in the same placement scope are flagged.
- **Browse and bind** — New signals keep the exact controller symbol, including MQTT topics, qualified OPC UA paths and TwinCAT paths. Sparkplug B uses the full Group/Edge/Device/Metric path. S7 addresses and comments stay out of the name. Mitsubishi follows the comment setting. Existing bindings keep their names. Symbols without a unique key require explicit mapping.
- **Reconnect replay** — Replay waits for the CONNECT stream and the signal’s provider. Display labels no longer determine synchronization.
- **Renaming a placed station renames its signals** - Renaming a placement or marker, changing a PrefixNode or switching **Global** on a signal renames every affected signal in one step and one undo, across documents, CONNECT, operator panels and the historian. Local names in ST programs stay local; explicit global references follow the new names. Swaps, cycles and duplicate targets are refused before anything changes.
- **Editing PLC signals in the Inspector** - A pencil next to the signal symbol marks the fields you can edit. Choose a signal's type and direction from a list, and write longer comments over several lines. The PLC binding is summarised in one line, warnings appear at the field they concern, and text fields use the full width of the Inspector.
- **Large layouts with many parametric parts** - The limit of 64 different parametric variants per scene is replaced by a memory budget for their geometry, so hall layouts with many individually sized walls, racks and conveyors load completely. Parts with identical geometry share it. If the budget is reached, Problems names each affected placement ("Parametric part memory limit reached").

**Fixed**
- **Signal comments** - Clearing a CONNECT comment restores the model comment in signal metadata, including for MQTT topics.
- **Wireframe** - Wireframe exit keeps your last reflection/AO choice, including changes made while wireframe was on.
- **Dismissed storage notices stay dismissed** - Closing a notice, for example about saved signal connections that point at missing objects, now hides it until its state changes. Before, it came back after every model load or editor change.
- **Sound on touch devices** - A touch now unlocks audio when it is released, with a retry for WebKit, so games such as the Pinball play sound on phones.
- **Project plugins in production builds** - A production build no longer contains the TypeScript source of project plugins; the plugins themselves still load.

**Internal**
- PLC signal inspector after the approved design (Type/Direction switch behind development gate signals.typeSwitch): one-line PLC binding summary per mode, warnings at their field, multi-line comment, no Value row, labels without an empty dot column and string fields across the value column; the switch previews `editor.signalSetType` before one undo step; without the gate Type and Direction stay the 6.11.4 selects.
- Adaptive quality during simulation (development gate visual.adaptiveQuality): the viewer can temporarily turn off reflections and ambient occlusion and cap rendering at 15 fps without changing the saved preset.
- **Project plugin discovery** - A production build from the canonical checkout no longer bundles the plugins and plugin sources of every private project; only the dev server searches those roots. Delivered and hosted builds still load the plugins of their own project.

## 6.11.3 — 2026-12-16

**New**
- **Hide floor (beta)** - For models with their own floor, select **Model settings > Scene > Hide floor** to hide the viewer floor and its mirror the next time you open the document.
- **SignalDisplay boards follow the view (Commercial)** - boards are shown only while their station is in view. Overlapping boards move apart and stay connected to their station, the active board keeps its place on top, and an expanding board opens towards free space instead of covering its own station. Boards marked **Always visible in critical** stay on screen at the edge.
- **3D push buttons and custom sounds in the editor (Commercial, beta)** - add a **PushButton3D** to a button cap and the editor sets up the base and the moving cap in one step; the button writes its own signal and its light follows the output. A **WebSoundEvent** can play your own short sound clip (up to 1 MB), which is stored in the model. AI clients use `editor.addComponent` and `editor.importSoundClip`.

**Improved**
- **Robot tools** - Swapping a tool in a robot socket (`layout.socketReplace`) is now stable.
- **Render diagnostics** - The simulation clock tooltip shows main-pass render time, including GPU time when available. A read-only benchmark reports timings and draw counts by pass.
- **DES statistics** - `des.stats` now returns the display name in `name`, falling back to the full path. Use `path` to identify a component even when labels match.
- **Breaking: DES snapshots** - Schema v5 preserves overlapping failures and station counters. Version 4 snapshots cannot be loaded. Start a new run to save a v5 snapshot.
- **DES failures** - A Station can fail on its own and through one or more Downtime components; each repair clears only its own failure and processing resumes once all have cleared. The Station's MTBF clock pauses during any failure, its repair timer (MTTR) keeps running.
- **Smoother Max Quality** - The floor reflection is drawn once per frame instead of again in the ambient occlusion and outline passes, which saves render time at the highest quality preset.
- **Trusted code runs without asking** - code that comes from the viewer's own site runs without a permission prompt. Examples are your own deployment, and demo or library documents that match the build. On web.realvirtual.io, project code still asks once per project, and other sites always ask. A decision is remembered for the verified project folder, so a copy in another folder asks again, and older permissions may be asked once more. Dedicated self-hosted installations mark themselves with `selfHosted` in `settings.json`. On an encrypted deployment, a plain glTF document opens without code permission instead of failing.
- **Factory Hall environment** - a new, brighter version of the hall with an overhang in front of the offices, side gates and a light floor. The **Reflection** settings now also mirror the model on the floor of an environment scene (WebGL), and the **Factory Hall** preset turns reflections on.
- **Shared models open in a calm view** - a recipient of a shared model sees the 3D view, the model's operator panel, the simulation bar and the view tools. The trust notice, the shared-model card and the full activity bar no longer get in the way, and their entries stay reachable through the compact menu. A shared model opens in its locked workspace (beta).
- **Shared machines run their own logic** - in a shared model, the model's internal signal links (for example PLC program → signal → drive) now work, so drives move and feedback signals update. Connections to external sources still need your consent. A shared model opened with its key and password counts as trusted for this session.
- **Clear message when a document cannot be opened** - a failed open now shows exactly one message (notification and **Problems** entry) with the name and the reason. It leaves an empty scene and the project overview instead of silently reloading the previous document, and a missing project folder is refused before anything on screen changes. AI clients get an explicit result from `web_document_open` and `document.create` (`opened: true`, or `superseded` when a newer open won).
- **Faster start** - the AI answer window loads only when you ask the first question.
- **Browser project always on top** - the **Browser project** is always the first row in the project list.

**Fixed**
- **PDF links open again** - PDF documents linked from parts, AAS links, alarm dialogs and diagnosis sources open in the document viewer again; since 6.11.2 clicking them did nothing.
- **DES run samples** - `des.run` component samples include `fill`, `capacity`, `inTransit` and `blocked` again; since the display-name change in `des.stats` they were missing from every sample.
- **Realtime simulation** - Slow rendering no longer forces the simulation onto the frame clock when the steps fit their budget and tick delivery is reliable. The clock tooltip suggests turning off **Reflection** or choosing **Fast** when rendering delays the simulation.
- **Signal displays** - Clicking or tapping a board frames the station and keeps the board under the pointer. Double-clicking it no longer zooms into a part behind it.
- **Closing a viewer during HDR loading** - an environment light (HDR) that was still loading when a viewer was closed no longer touches the closed viewer, and its texture is freed.
- **Memory across model switches** - Switching models (also via MCP) no longer keeps the textures and event listeners of the previous model; memory stays flat and Max Quality no longer slows down over time.
- **Editor export** - Exporting an imported model no longer drops a mesh that sits directly under a wrapper node (`__root__`, `auxscene`); before, only the mesh's children were written.
- **A project document stays yours after the editor** - returning from the asset editor to a document from a local or CONNECT project folder could show the shared-model banner, turn off live connections and stop autosave. The document now keeps its project identity and saves as before. `web_document_open` now prefers a project document over a built-in model with the same name or path.
- **Library window** - With very many folders the chip row no longer pushes the search field and the parts grid out of view; chips show the last folder name with the full path as tooltip.
- MCP: `mu.list` and `web_node_tree` now resolve the `__mu#<n>` path they report for spawned parts, and `mu.list` entries name the carrier a part rides on (`carrier`, `loads`).
- **Mounting a library tool on a robot** - dropping a tool from the library onto a robot flange mounts it on the flange socket instead of placing it on the floor.
- **Unreachable robot path points stay red** - a path point the robot cannot reach keeps its red colour while it is selected, hovered or next, and after you release its gizmo.
- **Blending from the first path point** - a path whose first point has **Enable blending** set no longer reports "unsupported".
- **Browser project in the project list** - the **Browser project** row opens again instead of failing with "That project could not be opened".
- **Documents keep their identity** - new documents get a unique id instead of one derived from their path. Renaming a document in the project overview keeps its id, and every saved copy (**Save as**, also of a built-in model) gets its own id, so links and references keep pointing at the right document.
- **Switching documents with unsaved changes** - **Discard** also removes the recovery draft, so it is not offered again. **Save** continues the switch only after the save has really succeeded, and cancelling a switch is no longer reported as a failure.
- **Save as** shows the new name (for example "Alpha 2") right away.
- **Links with `?scene=`** open the document in its project, like `?doc=`.
- **Project changes that fail are reported** - if the project list in the browser cannot be written, you now get an error instead of an apparent success. A renamed document keeps its old entry until the new one is saved, and a project that cannot be opened leaves the current project open with one message.

**Internal**
- **Share packages** (plan-2810 P1, gate `share.placements`, development) - "Share this model" shares a document with placements as a package of its saved documents; the receiver loads it only from the package, with save, copy, export and re-share locked.
- **Exclusive reference source per load** (plan-2812) - `viewer.loadModel(url, { referenceSource })` resolves every reference of the opened document (placements, nested placements, socket overrides, placements switched on later, reload) only from the given source; a reference it does not answer is missing, never a fallback. Groundwork for sharing models with placements.
- **Physics interaction** - Kicker can push a dynamic body along the contact normal or a local axis. ResetZone returns a dynamic body to a target after a delay. The Pinball example uses both components.
- **Open intent (development)**:
  - One realm-wide open intent with ownership at every install point and project adoption under the intent.
  - Opening ids are per viewer: grants and one-shot consent tokens belong to one viewer and one opening.
  - The live-consent replay survives the open-context copy.
  - Open residuals R2/R3 in LOP #1024.
- **Pose convention `ZUpEulerZYZ` behind the `plc.motion.posRef` gate (development)**: intrinsic Z-Y'-Z'' angles as preparation for PLCopen Part 4 v2.0 `SMC_POS_REF`. Schema keywords `enumGates` (gated enum values) and `authoringDefault` (add-time default).
- **Pinball demo components behind development gates (`physics.pinball`, `input.keyBinding`)**:
  - Bumper, BallReset and KeyBinding; the scene KeyBinding owns its keys.
  - MuJoCo region runtime: bumper kick, ball reset, drive adapter.
  - Internal Pinball project and generator.
- **Command registration**: eager command-registration modules carry data only (guard). `resolveNodeInput` lives in its own module. The environment-scene API moved out of the RVViewer facade. The AI answer window and the snap attach helper left the start graph.
- **Mobile game view (development, gate `hmi.gameView`)** - presentation mode for documents on phones: floating operator panels, a start sound and touch holds. The Pinball example uses it.
- **Pinball example** - spring plunger, kickback and slings. Internal project, not in any build.
- **Tests**:
  - Step-Hz command tests register their scene store per viewer. The mode-manager guard knows the ModeFacade read, and the primitive inspector test waits for the field groups.
  - `viewerSceneStores` has its own module and stays out of the embed HMI graph.
  - Waits on lazy UI use the shared 5 s budget.
  - Test doubles follow the new open lifecycle.
  - Regression test `open-intent-per-viewer` (security).

## 6.11.2 — 2026-12-14

**New**
- **SignalDisplay (Commercial)** shows live signal values and machine states on 3D panels attached to the model.
- **Import SolidWorks, Parasolid and NX files (Commercial, beta)** - the import has a **SolidWorks / Parasolid / NX** tab for `.sldprt`, `.sldasm`, `.x_t`, `.x_b` and NX `.prt` parts and assemblies with their exact geometry, without exporting STEP from the CAD system first. Assemblies are picked together with their part files or as one ZIP. Conversion runs in the browser or, when available, natively on realvirtual CONNECT; no CAD data leaves the machine.
- **Export meshes (Commercial, beta)** - export a whole layout, a selection or one part as GLB, OBJ, STL, 3MF, PLY or USDZ for Blender, slicers, CAD tools or Apple Quick Look. AI clients use the command `export.mesh`.
- **Export ST for a real controller (Commercial, beta)** - the **Export ST** action on a PLC program downloads one IEC 61131-3 Structured Text file with the program, the start values of its robot points in the group's pose convention and every PLC library GVL that declares an exported point. AI clients use the read command `plc.program.export`.
- **Author and test maintenance guides in the editor (beta)** - show and hide parts in a step, build an exploded view and play the guide inside the editor test.
- **Model settings on the top node (beta)** - simulation step, start state, controller mode, layout grid and operator panels are stored with the model and edited in one **Model settings** group at the top node, and in the **Model** tab of Settings.
- **The Online Library in every project (beta)** - the realvirtual Online Library is offered in every project without adding it to the project; switch it off under **Settings > Model > Libraries**.
- **Import NVIDIA SimReady assets in the editor (Commercial)** - the editor's import now has a **SimReady** tab: search the SimReady catalog with previews and vendor filters, and import an asset into the open document by double-click, Enter or **Import** - one undo step, with its hierarchy and supported joints already set up as Drives. The asset is copied into the project together with its license and attribution (CC-BY-4.0); the imported root carries an **Asset attribution** component that shows creator, license, source, revision and change notice read-only in the Inspector and survives save, reload and copying. Needs realvirtual CONNECT with SimReady support. AI clients use the command `editor.importSimReady`. Released for every edition that ships the Commercial CAD import, no longer only in development builds.
- **Now in beta: robotics, mechanics, 3D modelling and more (Commercial)** - robot home joints, arm configuration, robots on a frame rail, coordinated motion, follower warnings and handover, generic external axes for IK, PLC motion with a runtime follower, mechanism planner paths, socket replacement, the library selector, the import File tab, pose signal publishing, component faults in training scenarios and parametric shape operations (arcs, rounded corners, offsets, tapers, revolutions) are now available as beta.
- **Text signals (Commercial)** - the editor can add text PLC signals (output and input), and SignalDisplay rows can show them as value or reference, with `{reftext}` in the row format.
- **Factory Hall environment** - a baked factory hall can be shown around the model, centred on it and lit by a matching sky; choose it under **Settings > Visual** or with the **Factory Hall** preset. AI clients use the command `view.environment`.

**Improved**
- **Self-hosted viewers** can use the `selfHosted` setting on a dedicated origin to avoid repeated code prompts across project directories. Appliance and IIS deployments include the marker automatically. Workspace builds opt in. CONNECT and loopback keep their restrictions.
- **Signals of the selection in the hierarchy** - select a station or any part of it, in the 3D view or in the tree, and a **Signals** section below the hierarchy lists all of its PLC signals with live values, in the usual signal rows. Click a chip to toggle or force a value and release it again; the breadcrumb shows a parent's signals without changing the selection. Choose **Selection**, **Hover** or **Off** in the section header or under **Settings > Visual > Hierarchy**. Signal chips everywhere now force through the same commands as AI clients, and a signal nobody knows is refused instead of forced. AI clients read the list with `signal.ofNode`; it now answers for the node you name (`rootOfPlacement: true` for the whole placement).
- **Fewer confirmations** - the viewer remembers when you decline Google Analytics. Choose **Ask me again** under **Settings → Backup → Privacy** to change your decision. NVL import asks you to **Confirm replacement** only when replacing an existing interface. You can delete an empty folder or remove a local library link without a prompt. Library files stay in place.
- **Physics and robot inverse kinematics are no longer beta (Commercial)** - physics (parts that fall, slide and stack) and the robot IK solver are released as stable. The setting **Full physics - all conveyors** stays beta.
- **Place library parts in the editor (Commercial, beta)** - drag a part from the **Library** into the 3D view or onto a row of the hierarchy. The part is placed as a reference to the library document, not as a copy: it keeps its own name and its own component values, stays linked to the library after save and reload, and follows when the library part changes. Each drop is one undo step. The **Library** button is now also in the editor's tool strip. AI clients use the command `editor.placeAsset`. The layout commands of the Layout Planner (place, move, remove, snap) are refused inside the editor and name the editor commands to use instead. Library parts saved earlier without a library link are listed in **Problems**; place them again to fix them.
- **SignalDisplay boards (Commercial)** - boards use vertical leader lines, are smaller and translucent, keep the active board on top, offer an "i" panel with station details, expand on hover and can be anchored to a part; rows marked **Always visible in critical** stay on screen in *Critical only* mode. AI clients can switch the display with `signalDisplay.setMode`, `setScale` and `getView`.

**Fixed**
- **Code prompts (LOP #962)** - Verified projects and parts avoid repeated script prompts, including edited documents and authenticated encrypted parts. For HTTP(S) projects, the viewer remembers your decision for runtime JavaScript and external plugins by the verified directory URL of `project.json` and the project ID. Older ID-only permissions may prompt you once more. On `https://web.realvirtual.io`, bundled modules prompt only for a match outside the viewer's verified deployment. Plain glTF on encrypted deployments requires consent regardless of filename. Live permissions stay separate. Host share downloads on a separate origin.
- **Self-hosted viewers** - A viewer under `/app/6.11.3/` can run its own verified code there without asking. A viewer at `/` gains no extra paths. Only `https://web.realvirtual.io` can use the hosted exemption. Elsewhere, even with `hostedDeploy: true`, automatic trust covers the viewer index and assets, `/p/`, the viewer's own deployment directory and the configured same-origin project directory below the root.
- **Online Library** - Publishing a project with the realvirtual Online Library now works without a local library folder. Offline packages still include the required files.
- **Project publishing** - `publish:project` rebuilds scripts in a temporary copy even with `--no-build`, uploads same-size changes to imported helpers and stops before upload if a bound script is missing (LOP #961).
- **Video recording through MCP** - `web_record_video` now declares `seconds` as a required number, so clients that validate the schema can send the duration correctly (LOP #796).
- **Partner publishing finds the workspace projects** - the generated `.env` instructions now let `publish:project` find `../projects` automatically. If you received an older handover, remove `BUNNY_PRIVATE_PROJECTS_DIR=projects` from `.env` (LOP #964, partial).
- **A second placement of the same part keeps its name and values** - placing a library part twice in the editor gave the second copy no library link, so its name and component values were lost after save and reload. Every placement is now its own reference with its own name and values, and the Layout Planner shows the name you gave it.
- **Hold zones hand a part over in the same tick** - when one Hold zone lets go of a part and another active Hold zone contains it, the second zone now takes it in the same tick, whatever order the zones were created in, and before the drives of that tick move. A turntable or flip arm that starts turning right after the handover therefore carries the part without offset; the settle delays that were needed before each handover can be removed. Axis-activated Hold zones keep their previous timing.
- **CONNECT folder projects no longer freeze** - a project opened from a CONNECT folder reads live values without holding the document; signal writes and explicit edits take the document only for that change, also in a second folder tab.
- **No endless resync for interfaces without write resync** - when an interface reports that it cannot resync its writes, the automatic reconciliation stops for that connection until a reconnect, a new document lease or a change of the running interfaces; manual resync still works.
- **The loading screen stays until the layout is ready** - the progress overlay ("Creating layout…") no longer disappears before the scene can be used.
- **An authored start camera is kept** - a model's saved start view is no longer replaced until you change it yourself.
- **Integrating a second copy of a wrapped part works again** - a part integrated before 6.11 and a new placement of the same part are now compatible instead of being refused; signal mappings of such parts address the placed part, not one of its children.
- **Lamps light in their lens colour** - a lamp authored in the browser lights in the colour of its lens on every load path.
- **Radial library curves** - the collider box of a part on a radial curve from the library is centred on the part, not on its origin.
- **Hold zones switched on by a drive feedback take the part in time** - a zone whose activation is written by the drives in the same tick re-reads that activation, so it no longer misses the part one tick late.
- **Links in metadata open PDFs** - a PDF linked in a part's metadata opens in the viewer's document window; labels and boards pick in the order they are drawn.
- **Clearer CONNECT status** - a refused CONNECT request shows its reason next to the code, and the states *Waiting for document* and *License required* are named (with the next CONNECT release).
- **Images in a problem report are never dropped silently** - pasted or dropped images stay in the report dialog when its preview refreshes.

**Internal**
- **Command registration** - A startup graph test flags new implementation imports in command descriptors and freezes the dependencies of existing registration modules (LOP #943).
- **Partner hosting (development)** - Operators can initialize a customer project once and preview the files under one registered partner target. Removal and cache clearing remain operator tasks.
- **Parametric blueprints (development)** - The `parametric.shapeOps` gate adds bulge arcs, rounded corners, offset bands, tapered extrusions, revolutions and upright sweeps. Partial revolutions now cap both cut faces and include the solid volume in draft reports.
- **Numbered component instances** - The loader builds `Type_1` and `Type_2` for registered components. Bake recognizes node-claiming instances as behaviour and protects their nodes from removal. The suffix alone gives them no bake role or `pickMode` of their own (LOP #950).
- Feature declarations now accept a release gate, and the Inspector builds enum-list editors from the field schema.

## 6.11.0 — 2026-12-11

**New**
- **Demo gallery on the start page** - "What would you like to do?" now opens with one **Start a new model** entry (build from scratch or import your CAD in the editor) and a compact gallery of example models grouped by topic: Machine information system & 3D HMI, Virtual commissioning (PLC), Robotics, Layout planning and Discrete event simulation. Each card shows a short summary of what the example contains and opens it directly; a model can carry a **Try this** hint that tells you what to do first.
- **New robotics examples in the public demo** - two FANUC CRX robots carrying a bar together on one rail (ROTATE and FOLLOW from the operator panel), two CRX robots on their own tracks dancing face to face, a robot tool change from a rack, a UR10e packing chocolate bars, and a UR10e cell with an obstacle you can move into the robot's path and route around with an intermediate point.
- **Robot points you can see and move (Commercial)** - path points and PLC motion targets are drawn as coordinate triads with their numbers along one path line, and a running path marks its next target with an amber ring. Select a point to get the point toolbar (parameters, Teach, insert before/after, reorder, PTP/LIN, rotate) and move it with the transform gizmo, with one undo step per gesture. Released for every edition that ships the Commercial robotics, no longer only in development builds.
- **Robot tool socket and tool change (Commercial)** - a robot puts its tool down in a tool seat and picks up another one under IK path or Structured Text control, and the TCP follows the coupled tool. The **Tool** and **External axis** groups of the RobotIK Inspector are available in every edition that ships the Commercial robotics, no longer only in development builds.
- **Signals of a placed station stay its own** - PLC signals inside a placed asset are now named after the placement (`Placement.Name`), so several copies of the same station each keep their own signals. ST binds a signal locally first and never falls back silently to a global one; use `@signal`, the new **Global** field or a leading `/` in scripts and operator panels to address a global signal. Problems names signals whose scope changed and collisions between local and global names.
- **Robot reachability check and coordinate systems for PLC motion (Commercial)** - the MotionTarget reachability check (per-point reachable / out of reach with the reason, and the interlock that refuses a motion command to an unreachable point) and the PLCopen coordinate systems MCS / WCS / PCS with `MotionGroup.WorldFrame` are now available in every edition that ships the Commercial PLC, no longer only in development builds.
- **A PLC robot group needs only the robot (Commercial)** - a MotionGroup with Kind Robot and a Kinematics reference to the robot's RobotIK now takes its axes J1..Jn (and E1 for a rail) from the robot and moves the joint drives directly. No MotionAxis, no set-point signal and no Drive_FollowPosition per joint is needed any more; the Inspector and Problems show *Axes derived from RobotIK (J1..J6)*. ST programs keep working unchanged: `j1`..`jn` are bound when the program declares them as `AXIS_REF`. A joint drive that still carries its own drive behaviour (for example a leftover Drive_FollowPosition) is refused with a named reason, so a joint is never driven twice. For a real controller, author the axes with set-point signals as before; existing models keep working unchanged. To convert an existing robot group, first copy each axis's start set-point into its joint drive's StartPosition, because the simple form starts from the drive position; then remove the MotionAxis entries and Drive_FollowPosition behaviours. A robot group with derived axes runs in continuous simulation; DES snapshots of it are refused for now.
- Create a new document with the plus button below the logo or New document in Projects, open it directly in the asset editor when available, and find it in Drafts in the Browser project.
- **MU data from ST in DES (Commercial)** - the virtual PLC's `MU_*` functions (`MU_GET_INT`, `MU_SET_STRING`, `MU_LEN` ...) read and write the data of a part in discrete-event simulation too, and what a program writes is part of every DES snapshot. The DES check no longer refuses such programs; it gives the hint D7 when a program reads no signal that could wake it, because a change of MU data does not start a scan.
- **Start values for PLC array globals (Commercial)** - a writable `VAR_GLOBAL` array (`ARRAY[0..n] OF LREAL`) now accepts a literal start value such as `P_Pick : ARRAY[0..5] OF LREAL := [100, 200, 300, 0, 90, 0];`, as in IEC 61131-3 and CODESYS. Before, only `VAR_GLOBAL CONSTANT` arrays could have one. A robot point bound to the array still overwrites the value.
- **NAMESPACE for PLC globals (Commercial)** - `NAMESPACE GVL_Cell ... END_NAMESPACE` around `VAR_GLOBAL` blocks in a PLC program gives those globals the namespace `GVL_Cell`, exactly like a PLC library GVL of that name (`GVL_Cell.x`, `{attribute 'qualified_only'}`, same signals and start values) - the form the CODESYS project generator writes. This is a realvirtual dialect, not strict IEC 61131-3. Nested namespaces, POUs inside a namespace, names that collide with a library GVL and same-name namespaces that disagree on `qualified_only` are refused with line and column. `NAMESPACE` and `END_NAMESPACE` are now keywords.
- **Robot points with a PLC name (Commercial, beta)** - a robot point is one **Robot point** card in the Inspector; its **PLC name** section holds the MotionTarget fields. **Name for PLC…** in the point toolbar suggests `P_<point name>` and names, renames or removes the binding in one undo step; the name appears beside the point's number. **Used in** lists every program and library line that uses the name and opens it on click, and Problems report foreign or unused names. `ik.path.generateSt` creates an inactive ST program with its point bindings and GVL from a robot path.
- **Point tables for robot points (Commercial)** - a named robot point (MotionTarget) can now be a grid of up to 64 points, for pallet or rack slots: set CountX, CountY, CountZ and Pitch (mm, along the point's own axes). The bound PLC variable is then one flat table `ARRAY[0..S*N-1] OF LREAL` (6 values per point, 7 with a rail), point k at element 6*k (or 7*k); the program copies point k into a local position array with a FOR loop and passes that to the move. Copy ST declaration writes the table and the loop, the Inspector shows the table size, the grid points appear as markers while the point is selected, the reachability check tests every grid point and names it. A single point (all counts 1) behaves exactly as before. PLC array globals can now hold up to 448 values (was 16).
- **Move the rail on its own (Commercial)** - `MC_MoveAbsolute`, `MC_MoveRelative`, `MC_Halt` and `MC_Stop` on the `E1` axis handle of a robot group now move or stop the rail while the group stands (mm units, 0 = the rail drive's values). While the group moves or tracks, the block returns the new error `16#8021`; a group move started while the rail moves alone returns `16#8021` too. The joints J1..J6 still refuse single-axis blocks (`16#8001`).
- **DES hook `des.onClear` for behaviour authors (AGPL API)** - a material-flow behaviour can release run-scoped holds such as an axis claim in the new optional `des.onClear(self)`. Every clear of a DES run calls it (reset, restore, mode switch, a failed start, a standalone clear), so nothing stays claimed when the run is cleared.

**Improved**
- **Source copies with loads (pallet with cartons)** - a part made by a Source from a template that carries other parts, for example a pallet with cartons, is now a full copy: every carried part becomes a part of its own that rides on the carrier as a load and stays in place under it in the hierarchy. The Inspector and the hierarchy of a copy show the same components and values as the template, read-only, with the note **Runtime copy · not saved**, plus its live MU data. Behaviour on a carried part, such as a stopper, only runs once the part is unloaded or gripped, and copies never write model signals.
- **The hierarchy keeps its open branches** - switching between Editor, HMI and run mode, or going into a LayoutObject and back, no longer collapses the scene tree: the branches you had open open again, and the tree returns to its scroll position. The state is kept per document for the browser session.
- **PLC robot joint limits come from the drives (Commercial)** - MotionGroup uses each joint drive's TargetSpeed, Acceleration and Jerk. PTP moves synchronize within every axis's limits; Acceleration and Jerk apply even with UseAcceleration off. Edit the drives and deploy the PLC again to apply changes. The three Joint fields on MotionGroup are removed; existing models need a new motion and cycle-time acceptance run.
- **One look for every "Add"** - every place that adds something now uses the same button as **Add Component**: outlined in the accent colour with a plus, centred. **Add Component** is centred in the Inspector; **Add interface** sits fixed at the bottom of the CONNECT panel above **Log**; **Add signal…**, **Add Sparkplug B group…** and **Add bridge…** (Mirror / Mapping) are at the end of their lists, with **Add signal…** offering Import SEW / Browse / manual add in one menu. The Project Browser has **New…** fixed at the bottom (Document, CONNECT configuration, Folder) and **Add library…** at the end of the libraries; the projects list has **Add project…** (Link folder / New project). Inspector lists (paths, rows, entries, rollers, policy axes), ROS topics and services and **Add connection…** (now at the end of the Connections section instead of the component menu) follow the same form. An empty list shows the same button filled.
- Customer extensions (extensions/ next to projects/) now load in every customer workspace without a separate activation; hosted links still require activation.
- **Smoother VR on standalone headsets (Meta Quest 3)** - a VR session now renders at 80 % of the headset's recommended resolution with maximum fixed foveation, and switches to the **Fast** quality for the time in VR. Leaving VR brings back the previous quality; your saved visual settings stay unchanged. `?xrScale=1.0` in the URL restores full resolution (allowed range 0.25-2). AR is not affected.
- **Help for MU data and the JSON type in ST** - new user pages *MU Data from ST* and *JSON Type (realvirtual Dialect)*, and a separate AI guide `web_help("plc-dialect")` for the JSON type, which is not portable to CODESYS/TwinCAT.
- **A broken project link offers a choice instead of an empty viewer** - when a link names a document the project does not have, the error card lists the project's documents as links; when it names an unknown project, it lists the projects you can open. At most 20 entries, then a count; the "Open project overview" button stays.
- **The library FANUC CRX-10iA/L grips at its jaws** - the tool centre point of the built-in library robot now sits between the jaw pads of its SCHUNK EGH 80 gripper (182.8 mm further out along the tool axis than before, at the flange), so a taught point is where the part is held. `RobotIK.ToolOffset` follows (0.2428 m). Robot points taught with the old TCP now lie 182.8 mm short of the gripper; re-teach them, or move each point 182.8 mm along its own tool axis to keep the motion.
- **The library FANUC CRX-10iA/L carries real joint limits** - its six axis drives now have the FANUC joint speeds (J1/J2 120 °/s, J3-J6 180 °/s), Acceleration 600 °/s² and Jerk 6000 °/s³ (before 100 °/s, 100 °/s², 1000 °/s³). A PLC robot group takes its joint limits from these drives, so a placed CRX moves at realistic speed without per-document settings.

**Fixed**
- **A spawned part on a reversing conveyor no longer stays invisible** - when a conveyor runs backwards after a source has spawned a part, the grow-in effect now ends and the part becomes fully visible; the `?effects=off` workaround is no longer needed.
- **Placed library parts in the asset editor** - after save and reload a placed library part can be renamed, moved to another parent and deleted again; only the inside of the referenced asset stays protected. Layout planner commands (`layout.place`, `layout.move`, `layout.remove`) are refused in the asset editor with a clear message instead of silently creating a copy without meshes or library link.
- **Robot actions in the bottom toolbar** - selecting a robot no longer shows an empty toolbar after the Commercial PLC loaded first: the robot actions (New path, Home, Jog, Run, Reachability, Export program) appear again for every robot, including robots placed from the library in the planner.
- **Gripper onto a robot flange from the snap picker** - clicking the snap marker on the flange of a placed robot opens the picker again and lists the grippers of attached library projects such as the realvirtual Online Library; choosing one mounts it on the flange socket, and the robot uses the gripper's TCP.
- **Save as… names a new draft in the browser project** - the named document is saved outside Drafts and the original draft is moved to the trash.
- **Blended linear robot moves on spherical-wrist robots (Commercial)** - linear moves with blending (for example on an ABB robot) use the correct joint chain, and every corner that cannot be blended or whose radius is reduced is reported in Problems at that point instead of a silent stop-and-go.
- **A click on a menu or dialog over a gizmo handle is no longer swallowed** - the drive-axis and Move/Rotate gizmos only take a press or hover aimed at the 3D view itself, so a menu item or dialog button lying over a handle works again instead of starting a drag.
- **A robot group with an Axes list no longer jumps at start** - each listed axis now starts at its drive: on deploy at the drive's StartPosition, on `MC_GroupEnable` at its current position. Before, the joints moved to 0 (or HomeJoints) when the group was enabled, and a rail carriage connected with Drive_FollowPosition jumped to 0 at simulation start, so programs needed a start move first.
- **CONNECT performance can be set from any document** - in a document without its own CONNECT configuration ("CONNECT gateway only") the Performance setting (Low/High/Realtime) failed with "No CONNECT configuration is active for this model". The performance level is a gateway-wide setting and no longer goes through the document's configuration lock.
- **Take over CONNECT from another browser session** - when another tab or window holds the CONNECT configuration, the CONNECT panel's Configuration row now names that session and offers **Take over** with a confirmation; the other session loses control and becomes read-only. This works on every CONNECT, also without write seats: `connect.writeSeatTakeover` (MCP `web_connect_write_seat_takeover`) now also takes over the document lease of a CONNECT that has no write seats, and without arguments it takes over the document open in this tab.
- **Cycle times are correct at every simulation speed** - a faster simulation now runs more simulation steps per second instead of longer ones, so PLC handshakes, robot paths and cycle times at 4× or 20× are the same as at 1× (LOP #285). The speed selector offers 0.25× to 20× and shows requested → reached when the computer cannot keep up (`20× → 7.3×`); with a real controller connected it warns that the speed accelerates only the model. Videos record at the selected speed; followers in a multi-user session show the leader's speed.
- Problems now offers **Store as address** for layout references into placed assets when the exact target is available. The reference binds immediately; **Fix all N in this document** repairs several references in one undo step. Save writes the addresses to the file.
- Scaled placements now load with their content in the correct position, including when a disabled placement is switched on again.
- A reference stored as a path from the model into a placed asset now shows in Problems as "not bound" naming the existing node, instead of claiming the part was baked away; a name-only match no longer claims "it works now" (LOP #209).
- Adding a component to a part inside a placed asset is refused with a reason; a no-op no longer writes a macro line (LOP #768).
- Opening the PLC editor or loading a model no longer changes the document. The first save creates the program with its source in one undo step.
- Attaching an FMU keeps a copy in the project for command and macro replay; saved GLBs continue to embed the package.
- Snap picker placement is command-backed and recordable, including main-model snaps and snaps with duplicate names.
- Quick Edit group/kinematic, maintenance and mechanism add actions now follow the same rules as the AI commands, and recorded macros keep the effective values.
- Drive Behavior buttons and AI commands now share the same refusal rules: a Drive is required, duplicate behaviors are refused, and two moving behaviors cannot control one drive. Recorded Add Component macros keep the effective fields, including lazily loaded defaults and any implicitly created BoxCollider, so replay preserves those values.
- The demo terms notice can be closed with OK or X and stays clear of controls on phones. Closing it only records that it was seen; actions still ask for terms acceptance. Terms remain available in the welcome footer and the legal link.
- The top-bar "Share this model" button is hidden on phones; sharing remains available through the share command.
- **Re-importing or rebuilding a Y-up CAD part no longer comes back rotated** - a STEP part imported as Y-up keeps that axis when it is re-imported or rebuilt after the browser's CAD cache was cleared, and the Y-up and Z-up imports of the same file no longer share a cache entry.
- **Close meshes for every exact CAD source** - the AI tool `editor.importCad` with `closeMeshes` now also closes SolidWorks, Parasolid and NX parts, like the import dialog, and the dialog's checkbox is named **Close meshes** instead of "Close meshes (STEP)".
- **Saving after a field change in the asset editor** - changing a field while a scene is open in the asset editor and then saving the scene no longer fails with `NodeNotFoundError` (seen with "Save as" documents and models whose top node has a different name). Leaving the editor is now one entry in the history, **Return from editor**: everything done before it is kept in the state the editor gave back and is never looked up by name again. Undo of the entry shows the scene as it was before the editor, Redo brings the editor's state back. If that state is no longer held in memory, Undo or Redo is refused with a message in the Problems panel instead of guessing. While the history holds a Return from editor, opening a placed part from the editor and **Save settings into model** are refused with a message; save the scene and open it again to use them. If the scene cannot take the editor's work back when the editor closes, the work is kept and the Problems panel shows **Return from editor failed**: the scene cannot be edited, saved or replaced until the next save, or opening a document, has given the work back. Unsaved changes written by a newer version with edit kinds this version does not know are set aside instead of being applied.
- Saving a browser-project document after editing it in the asset editor no longer deletes the file.
- Removing a part placed in the same session now takes all its edits along by the part's identity, not by its name: saving no longer fails with `NodeNotFoundError` also when the part was renamed or had a nested part switched off before it was removed, and a part that later takes the same name keeps its own values. Undo of the delete brings the edits back, Redo removes them again.
- In the asset editor on a scene document, an edit made in the same step as renames now belongs to the part that holds the edited path after those renames. Before, it could be assigned to the part that held the path before, and removing that part later dropped the edit silently.
- **VR and AR in every model** - the VR button (headset browsers such as Quest) and the AR entry (phones with WebXR AR) now appear for every model and project, not only for the built-in demo. The VR/AR code loads only when the browser can start an immersive session (HTTPS, WebXR, WebGL renderer); elsewhere nothing extra is downloaded.
- Selecting or hovering an assembly now also highlights its lamps, pipes, tanks, movable units, energy chains and textured belts, not only its static geometry - in the planner outline and in the fill highlight alike, including parts under a nested drive.
- Ctrl+click (Cmd+click on macOS) on an object in the 3D view adds it to the selection or removes it, like Shift+click and like in the hierarchy - also in the layout planner.
- The asset editor shows a short hint when a selected object shows no move gizmo: press T to move it, or - for the model root - that it cannot be moved. The Move tool still starts switched off. (Commercial)
- A robot whose 6-axis chain has a sheared frame now names the node when it is rigged, instead of failing without a reason.
- **Add Component in the editor follows the same rules as the AI tools** - every entry of the Inspector's Add Component menu now runs the add command (`editor.addComponent`), so it applies the same rules and creates one undo step. Before, the menu could add a component where the command refuses it, for example on a LogicStep object or a second Drive on one node. A refused add now shows its reason below the button, with the same text an AI agent gets.
- **Robot points (MotionTarget) follow the deployed work object (Commercial)** - a point bound in ST is now published relative to the WorkObject of the running PLC deployment, the frame the motion uses. Before, reassigning `MotionGroup.WorkObject` without redeploying published the point relative to the new frame while the robot still moved relative to the old one, so the robot could go to the wrong place. The new WorkObject now takes effect with the next deploy, for the point and the motion together.
- **Less memory lost when switching models (partial fix)** - switching documents kept parts of the previous model in memory, so a tab that switched models for a long time (for example an HMI that cycles through models) eventually ran out of memory. Sensors, Sources, Drive_FollowPosition, FreeBody and Movable now release the previous model on a switch: in a test with 50 switches about half as many old models stay in memory and memory grows about 30 % slower. The leak is reduced, not fixed yet; reload the tab after long switching sessions until the complete fix follows.

**Internal**
- Development: Bumper, BallReset and KeyBinding components with schema-driven Inspector editors, identified signal writers and lazy feature gates (plan-2738 P2a).
- plan-2726 P2 (gate `robot.pointGizmo`, stable): commercial MotionTargets use the shared pose gizmo, configuration stepper and declarative popover; `motion.target.set` shares UI/MCP/macro validation and undo. “PLC sees” reads the published GVL conversion. Revisioned worker checks bound individual solve time and publish Auto-rail tables only when complete; unreachable crosses use the shared tint.
- MotionTarget plain points (plan-2711 Block B): optional Configuration and Rail, Position provenance through ST array copies, common configured IK selection for activation/blending/reach, bounded cold rail search, accepted Configuration in DES snapshots, raycast-free point/group triads and shared nullable numeric editing. D20 retains the current branch for active-frame PTP with named refusal; reachCheck and coordSystems stay development gates here; the stable promotion (Thomas D16) follows as its own two-step gate change.
- Test links (plan-2677, `doc-web-debugging.md`): `?fresh=1` loads a project document past every persistent byte cache without deleting or overwriting anything (no GLB blob cache, no CAD/parametric cache, no eviction, no draft applied or autosaved, no session resume); `?source=connect` takes `?project=` only from its CONNECT folder and otherwise shows the error card, never another source; `web_status` gains `project` (`id`, `backendKind`, `sourceKey`, `documentId`).
- CAD import from a CONNECT project folder sends paths instead of bytes.
- Seam surface and seam contract tests (plan-2673, plan-2598 2.4a): `tests/fixtures/seam-surface.json` pins and versions the plugin surface (`PluginContext` with facades and augmentations, `UIPluginRegistry`, `FeatureLoader.define`, `CommandRegistry.register` and their named types) with a journal, the seam profiles, known gaps and a scanner-checked classification of every registration point (`node scripts/seam-surface.mjs`). New fake-plugin harness `tests/helpers/seam-harness.ts` with contract tests for `features.define`, UI slots and `commandRegistry`; five known gaps go to plan-2598 2.0/2.2, 2.1 and 2.14. No runtime change.
- Robot point solutions (plan-2664 P2): the configuration counter opens the shared Solutions popover in both toolbar placements, with separate saved/current and live/closest markers, gated arm labels, real-limit warnings and rail-aware hover ghosts. Selection uses the existing solve command; the new read-only `ik.target.solutions` command exposes the same data through `web_query`. Owner-scoped popover teardown and reusable preview controllers release on removal, model change and deactivation; covered Jog/point previews resume after hover.
- Inventor import (.ipt/.iam) in development (plan-2655)
- IGES import (.igs/.iges) in development (plan-2655)
- NX assemblies in the SolidWorks/Parasolid/NX import (`xt-import`, development, plan-2639 P2): rv-xt 0.3.0 reads an NX assembly `.prt` with its part files (or a ZIP) as one STEP assembly - instance tree and positions from the NX frames, mixed mm/inch, parts resolved by exact file name, the root is the one unreferenced assembly (several are refused by name), missing parts named. The import grouping hook may now answer asynchronously with ignored files and notices (`ImportGroupResult`, generic); the xt provider classifies `.prt` files with the bounded `rv_xt_probe` (feature bit 8, ABI stays 1) so the set stays one job in the browser and as one CONNECT upload. In the browser an NX assembly set may be up to 128 MB (measured: about 11× the set in converter memory); NX files stay limited to 25 MB each. Import names and CADLink follow the root rv-xt confirms; a foreign `.prt` stays its own job; a folder added to a picked NX assembly brings its parts and referenced sub-assemblies, not saved copies.
- IGES (development): the File tab offers **Close meshes** for IGES, and IGES parts are welded like STEP in the dialog and in `editor.importCad` (plan-2636).
- Development File import tab with format detection, folder grouping, registered-format list and serial batch results (plan-2662 P1; validation pending).
- Add declarative import formats, lazy format detection and named foreign-format refusals.
- Development: lazy Commercial mesh export (`export.mesh`) for GLB, OBJ, binary STL, binary little-endian PLY, Core 3MF and USDZ, from authored document bytes with resolved references. Optional worker decimation accepts a 0.01–10 mm error bound and reports reduced/skipped geometry and triangle counts; abort releases the workers. 3MF uses welded millimetre/Z-up parts, base-material colours and a deterministic ZIP without slicer project metadata. USDZ uses metres/Y-up and expanded instances.
- SimReady Editor import (stable, `simready.editorImport`, plan-2632): separate searchable picker, vendor filters and the shared `editor.importSimReady` command; reuses the project copy and license writer. CAD imports initialize their components immediately, with lazy component activation and versioned source provenance for replay. AssetAttribution is a lazy private metadata component with read-only fields. Rebuilds reject a changed converter build.
- SolidWorks, Parasolid and NX import (`xt-import`, development, plan-2629): a new Import tab reads `.sldprt`, `.sldasm` (with its part files or as a ZIP), `.x_t`, `.x_b` and NX `.prt` with exact geometry via rv-xt (compiled wasm, Commercial) and tessellates through the STEP import, in the browser or on CONNECT. Import results may now declare `closedWeld` (closed-mesh weld for exact B-Rep sources, no format list in the core); CADLink re-import passes the stored up axis to the provider (`CadImportOptions.zUp`) and its file picker offers every registered CAD format.
- **Multiuser in the local network without a project (development, gate `multiuser.lan`, plan-2620)** - with CONNECT's *Allow multiuser in network* on, "In network (CONNECT)" in the Multiuser panel finds the LAN address by itself, provides the saved document encrypted (RVMU blob v1) and copies a guest link to the LAN host; the guest needs neither the project nor a key, loads the model with progress and resume, checks its hash and then joins. Multiuser crypto now falls back to @noble/hashes + @noble/ciphers (lazy) where the page has no secure context; followers refuse snapshots of another document; clients send the relay heartbeat when the relay announces it.
- Mounting height for library parts (`WebPivot.MountHeight`, mm, default 0): a part with a mounting height is placed hanging at that height in the planner, Drop to surface no longer pulls it down, and its Y handle stays available. An explicit `y` in `layout.place` (also 0) and `onto` or a port snap win; `y` is now optional. Parts without the field behave as before.
- Model receiver workspace locks (`share.modeLock`, development): deployment > share-link `rv_share.mode` > `SceneSettings.ShareLockMode` > demo viewer, with document-scoped receiver locks and a workspace choice in the Share dialog. New models author `SceneSettings.Start*`; `WebStartLayout` is deprecated for new models, while existing models continue to show and edit it unchanged in Model settings with whole-block source precedence. Share notices use a common glass-card style. Two further Sharing switches apply to receivers only: **Lock model** (`ShareEditLocked`: no model change, PLC code read-only) and **Block saving and export** (`ShareExportLocked`: no save, export, re-share or copy, AI tools included) — an application lock, not copy protection.
- Robot follower handover (`robot.followerHandover`, development): a `Drive_FollowPosition` on a robot axis or rail whose input the simulation writes (ST program, LogicStep) no longer overwrites an IK path, goTo or Jog; afterwards it holds the reached pose until its input is written again (same value included), Scale/Offset change or Enable turns on. DES snapshots keep that state, also without the robot tools loaded, and refuse capture and restore by name while a goTo or Jog runs. The same handover applies to `ik.robot.moveTcp`, the posing point editor and the DES RobotHandling cycle. A live, forced or multiuser takeover during a path, goTo or Jog ends that motion with a named reason in the same tick, so the external value shows at once; leaving a multiuser session leaves no old hold behind. The robot-follower-handover warning then lists only followers whose drive is unresolved. Without the gate everything behaves as before.
- LibrarySelector (`library.selector`, development): choose socket parts from the standard online library with collection/search filters, previews and keyboard controls. Selection follows the socket; browsing and replacement leave `project.json` unchanged.
- Socket replacement (`socket.replace`, development): the shared core command replaces internal-build gating and remains available without the planner.
- Robot point toolbar (`robot.pointToolbar`, stable): Move, Teach, insert, Delete, reorder, interpolation and configuration actions share the command registry; the point window keeps parameters. Numeric pose, Align and parameter commits use commands with one undo step and restore refused drafts.
- Robot point triads (`robot.pointTriad`, stable): path points and PLC motion targets are drawn as coordinate triads of constant screen size (shared `rv-pose-triad.ts`), the selected point with a ring, numbers beside the triad.
- One path drawing (`path.visual`, stable, plan-2585): robot paths are drawn by one block (`rv-path-visual.ts`, loaded on demand) - line, triads, numbers and, while the path runs, a solid amber ring on its next target that jumps on to the following point. A running coupled path (WorkObject) is drawn, picked and reach-checked in its moving frame, on a rail at the rail value the run would use there. DrawPath hides the line, DrawTargets the points (the ring of a running path stays). Delta (MechanismPath) waypoints use the same drawing; PLC motion targets are drawn by it too, unchanged in look. Paths of placed content are drawn only while their robot, path or a point is selected. New field `IKPath.Role` (Program | Sample): a Sample path (the example path of a library robot) runs by itself and is drawn only while the document has no program of its own for that robot (an IKPath with a point, or a MotionGroup); a self-started sample run stops when such a program appears. `ik.path.setSampleActive` / **Enable sample** switches it on for the session. Role is read-only in placed content. Without the gate everything behaves as before; a Sample path never starts by itself.
- PLC motion coordinate systems (`plc.motion.coordSystems`, stable, Commercial): Robot groups accept `MC_COORD_SYSTEM.WCS` relative to the new `MotionGroup.WorldFrame` (empty = MCS; scaled or deleted frame = `16#8010`); `MotionGroup.PoseConvention` (`YUpEulerXYZ` default, `ZUpEulerZYX` = the axes and A/B/C numbers of the robot program export) applies to every ST pose of the group; `MotionTarget.CoordSystem` publishes a point in MCS, WCS or PCS (default PCS, unchanged).
- ST program export (`plc.program.export`, development, Commercial): the read command and the Inspector action **Export ST** on a PLC program produce one IEC 61131-3 `.st` file - header comment, the program's own code unchanged except for the start values of its bound points (the published pose in the group's convention), then every PLC library GVL that declares an exported point (unchanged except for the start values, wrapped in `NAMESPACE <GVL name> ... END_NAMESPACE`), then `RV_WORLD_FRAME` / `RV_WORK_OBJECT` as constants when set - with warnings instead of silent assumptions. Without the gate the command answers `unavailable`.

## 6.10.3 — 2026-12-07

**Fixed**
- Typing in the PLC (ST) code editor no longer triggers viewer shortcuts: pressing "f" types the letter instead of framing the camera, and other single-key shortcuts (search, help, panels, simulation, measurement, robot jog) also stay quiet while a code editor or text field has the focus.
- The hosted demo and delivered workspaces open the bundled sample project again on a fresh browser profile, instead of an empty "Browser project".
- Entering the Editor no longer logs a React "Cannot update a component while rendering a different component" warning, which could escalate to "Maximum update depth exceeded".

**Internal**
- Hotfix on realvirtual-v6.10.2. LOP #741 backported (window stack and Escape-claim parts not applicable on this base); BundledBackend manifest read memoised as a promise; SlotRenderer stages its UI rules during render and publishes them after commit (editor render loop, part 1).

## 6.10.2 — 2026-12-04

**Fixed**
- Saving a browser-project document after editing it in the asset editor no longer deletes the file. Deleting a document in a browser project no longer removes data that another document or project still uses.
- MQTT Sparkplug B interfaces are created read-only in the Add interface dialog (no question about writing inputs to the PLC), and the CONNECT panel no longer reports "Connected, but no PLC outputs received" while Sparkplug values arrive (use CONNECT 1.12.4).
- PLC inputs set by the model (for example sensors) no longer stay at an old value after a page reload or a reconnect until CONNECT is restarted. On connect, the model's value of each such input wins over the gateway's stale value; values the PLC side sends later win as before.

## 6.10.1 — 2026-12-03

**New**
- (Beta) MQTT Sparkplug B in the CONNECT interface dialog (requires CONNECT 1.12.3).

**Fixed**
- The project list shows every CONNECT project folder as its own row, also for two copies of one project (for example git worktrees); the caption tells them apart and shows the full folder path with CONNECT 1.12.3.
- Saving a layout no longer fails with `NodeNotFoundError` after a part placed in the same session had its parameters changed (`layout.setParams`) or another value edited and was then removed. The removed part's edits now leave with it, and a part placed again at the same spot no longer inherits them; Undo of the delete brings them back.

## 6.10.0 — 2026-12-01

**New**
- **Swap a robot or part on a socket in one step** - `layout.socketReplace` replaces what sits on a socket as one undoable command. A swapped robot keeps its paths, tool, signal mappings and PLC bindings, and the reachability of its paths is checked again automatically.
- **Robots in the asset editor** - create a robot (RobotIK, IK paths, IK targets) by command, edit its fields in the Inspector, preview its motion and teach paths directly in the asset document; a **Make MU** button turns a part into a movable unit.
- Robot jog step size and speed: set a step (1/10/100 mm, 1/5/15 deg) or continuous jog and limit the jog speed per robot.
- **Blending for robots on a rail (Commercial)** - PLCopen transition blending now also works for robot groups on a linear rail (`E1`): LIN and PTP corners are blended, the rail moves continuously through the corner zone with its own speed, acceleration and jerk limits, and on a PTP move the corner distance counts in the unit of the axis that needs the longest move time (mm for the rail, degrees for a joint). Blending of an IK path on a robot with a rail is not available yet.
- **IK path blending on a rail (Commercial)** - IKPath blending now also works on a robot on a rail: the rail moves through the blend zone as one more channel within its own limits, corners are measured in real millimetres from each target's rail value, and a point-to-point corner counts in the unit of its leading channel (rail mm or joint degrees).
- **PLC arrays** - a GVL can declare array globals with one signal per element, and a robot point (MotionTarget) can bind to an element of such an array.
- **PLC-driven robots in the hover menu** - Open ST program jumps to the controlling program; teaching and path items are refused or hidden while the PLC drives the robot.
- **Trusted code sources** - code from origins you list in the settings runs without the consent prompt.
- **Library catalogue** - a simple 3D preview per part, licence and attribution behind one icon per card, and a click on the catalogue picture opens the part in an empty planner scene.
- **Project kinds** - filter chips, a kind badge per row and a Kind menu; libraries are the fourth project kind.

**Improved**
- Moving several objects in the planner, or dropping one onto a surface, is now one undo step
- **Security: updated runtime dependencies** - all high-severity npm audit findings in the runtime dependencies are fixed, as well as almost all moderate ones. Every delivered workspace now carries a CycloneDX software bill of materials (SBOM) of its runtime dependencies in `sbom/`.
- **CONNECT updates in one place** - Settings > CONNECT lists every update CONNECT offers (CONNECT, web build, hosted viewer, workspace), with "Check now" and one-click install of the web build; blocked updates name the reason and link to the setup page.
- **Faster collision checks (Commercial)** - collision checks for robot poses and paths (`collision.checkPose`, `ik.path.check`) and gap measurements use a compiled collision kernel that runs locally in the browser, with the same collision results. Parts that do not fit its memory budget, or a browser without it, use the existing check.
- **Robot program export checked against realvirtual Unity (Commercial)** - KUKA KRL and FANUC LS programs now match the output of realvirtual Unity 6.3.6 for the same robot path, apart from documented, deliberate differences; the program header says so. Wandelbots NOVA is not verified yet.
- **Reload when the viewer stops responding** - Reload is available in Settings > Help & Diagnostics and on the error screen. The loading screen offers Reload after 30 seconds without progress; existing unsaved-work warnings still apply.
- Clicking a robot path point selects it directly; a stopped robot jumps to the point, a running robot keeps running and a ghost shows the point. Selecting the robot no longer moves it to the first path point. The paths of all robots are shown by default and can be switched off as the new **Robot paths** overlay in the Display panel.
- Deleting a robot point that other paths or a PLC variable still use is refused with their names; confirming the delete removes the point, its path entries and its MotionTarget in one Undo step. Deleting a whole robot cell still works without asking.
- Macros now record transform steps with all absolute values (older partial lines replay unchanged) and solve robot points again during replay, with a warning if the arm configuration changes.
- The Linear Axis carriage is the 7th axis of the robot attached to it, and a robot attached to a carriage mount moves with the carriage. Setting an external axis for such a robot reports its existing family axis without changing the document.
- Snap names may carry an instance suffix `_<n>` while keeping the same connection type, allowing the viewer to address one robot mount per carriage in a Linear Axis family.
- Robots and parts attached to a family snap keep their size; scaled attachment targets are refused with a Problems entry.
- Selecting something pins the context toolbar; the selection outline switches itself off for very large models.
- An Inspector edit on a parametric object asks for generator consent instead of refusing.
- The public demo starts quietly: the scene runs first, prompts appear with the first action.
- A link to a document (`?doc=`) also opens in a private window or with site data blocked; before, it showed "This demo scene is not available".
- The floor of a scene with placed parts fades softly into the background again; it no longer sometimes ends in a hard horizon line.
- Opening a folder project with missing cached file metadata no longer rewrites its manifest just to fill the cache; descriptions that differ from regenerated files are kept on the next real save, and a shorter file-summary prefix cannot replace longer project text.
- Document descriptions missing from regenerated files are kept in the project; Problems offers **Write into file** to restore them.

**Fixed**
- A running IK path segment keeps its destination through pause, blending, tool changes and DES snapshots; the next segment starts where the robot is.
- UR program export: no identifier for unmapped IO, and a refused model is explained in plain English.
- `?scene=` drops a leftover `?doc=`, and `?project=&doc=` deep links work reliably, also with CONNECT.
- Regenerating the thumbnails of another project returns to the previous project and document.
- Tooltips of limited rotary drives show signed positions, like their limits.
- Highlight overlays follow the visibility of their source.
- A collapsed zoomable window is no longer lifted by its hidden content.
- STEP import drops primitives that reference no data.

**Internal**
- Maintenance guide authoring and verification (`maintenance.authoringTools`, development): `LogicStep_SetVisibility`, a warning for actions on a step's child node, `maintenance.*` commands, the guide in the editor test session, `editor.addExplodedView` with an inspector dialog and `web_eye guideOverlays`.
- Arm configuration switch while jogging (`robot.armConfiguration`, development): step through the solutions of the current tool pose with a ghost preview; Home during jog.
- Robot points moved with the common transform gizmo (`robot.pointGizmo`, development).
- Robot follower warning (`robot.followerWarning`, development) and the model top-node setting (`modelSettings.topNode`, development).
- PoseSignals (`poseSignals.publish`, development): public node pose feedback in World, source Parent or a referenced frame, with mm/Euler XYZ signal slots, validity diagnostics and publication after motion. Continuous simulation only.
- Movable hand movement (`movable.handMove`, development): lazy HMI drag and runtime `movable.move` / `movable.reset`, with parent-frame axes, snapping and ownership refusals.
- **Generic Auto rail search (development)** - Reduced the deterministic search budget to 480 iterations to shorten difficult solves; exhausted searches return `SearchExhausted`.
- **Auto rail positioning for more cobots (development)** - development stage (release gate `ik.externalAxis.genericAuto`) can solve the rail and six joints together for cobots outside the UR geometry, such as FANUC CRX. Auto returns the nearest reachable rail value, not the cheapest one; choose Fixed for a specific value. Recorded generic Auto targets retain their solved joints and rail value for PTP macro replay without solving.
- Robot point to ST binding from the hover menu (Use in ST program / Open ST binding) and an ST status row in the point window (`robot.pointBinding`, development).
- Online library in every project (`library.online-app-wide`, development): the realvirtual Online Library is offered as a lazy, implicit library node in every project, switchable in Settings > Model > Libraries, without a `project.json` write.
- Collision groups and pairs derived from the kinematics (`collision-derive`, development) with Override policies and self-collision in path checks.
- Release gate: every release runs a dependency audit (`scripts/dependency-audit.mjs`, exceptions in `dependency-audit-exceptions.json`); high/critical findings in runtime dependencies block the release.
- Release info mails to WEB customers with a customer summary (release-cut notify).

## 6.9.1 — 2026-11-27

**New**
- **Robot points as named PLC variables (Commercial)** - add **MotionTarget** to a robot point, pick its MotionGroup and the name of an `ARRAY[0..5] OF LREAL` global (`ARRAY[0..6]` with a rail) and the PLC program reads the point as `Position := P_Pick`: X, Y, Z in mm and Euler angles in degrees in the WorkObject frame. Moving the point publishes the new pose for the next scan, undo restores the old one, and reset and deploy apply it before the first scan. The program may also write the array; the last writer wins. Problems names missing or mistyped variables, wrong lengths, double bindings and contradicting robot assignments.
- **Project folders managed by realvirtual CONNECT** - every project folder below a root you approved in the CONNECT tray appears in **Projects** by itself (or one a local AI agent linked with `project_link`) marked **via CONNECT** and opens without a folder dialog or a permission prompt; reading and saving work like a folder you added in the browser: last writer wins. `web_project_list` and `web_project_open` list and open these folders too. If the same project is also added in the browser, it is shown once, via CONNECT. Not available for these folders in this version: Delete project, importing a project archive into them, and packing them with their libraries. A `connect/` configuration inside such a folder is not loaded; the row says so. Everything stays on this computer: the page CONNECT serves reads and writes the files through CONNECT on the same machine.
- **Universal Robots program export (Commercial)** - Export URScript locally from an IKPath, with feature or baked frames, speed and acceleration options, CONNECT IO mapping and exporter warnings; no cloud service is used.
- **KUKA program export (Commercial)** - Export KRL .src/.dat templates with tool and base IDs; ported from Unity, parity not verified, with no controller run check.
- **Wandelbots NOVA program export (Commercial)** - Export Python SDK templates with targets converted to base; waits are comments only; ported from Unity, parity not verified.
- **FANUC program export (Commercial)** - Export LS templates with user frame and tool numbers; CNT approximates blend distance and J2/J3 coupling is uncorrected; ported from Unity, parity not verified, with no controller run check.
- **PLC robot motion path checks (Commercial)** - `motion.path.check` lets an AI assistant check PTP/LIN candidate paths for reachability and sampled collisions without moving the robot, and compare estimated durations using deployed group dynamics. It also reports the moving parts' minimum sampled distance per move and overall (`minGapMovingMm`, `minGapMovingKind`), with `closest.basis: "moving"`; the all-parts `minGapMm` is retained. Results identify incomplete checks and trapezoidal fallback timing; corner blending and continuous collision detection are not included.
- **Robot path reachability in the hover menu** - Reachability shows the active path's cached geometric check as unknown, ok, warn or error. Click unknown to check with a visible Checking... state; click a warning or error to select its cached problem point. Reported collision hits give error (red): a hit is a real collision, although sampling can miss a brief collision between samples. Point, path, rig, limit and placement edits invalidate the result; hovering runs no calculations. Checks and selection are read actions and save nothing.
- **Collision check for robot poses and paths** - an AI assistant can ask whether the robot collides with anything that has a collision role in a given pose (`collision.checkPose`, by axis values or by target) without moving it, and `ik.path.check` now samples the whole path and reports where the first collision of each segment lies and the smallest gap. The path check is an approximation: it does not reproduce the ramps of point-to-point moves and can miss very thin obstacles between two samples. Parts that should not be checked simply get no collision role. Everything runs locally in the browser.
- **Robot program preview from the hover menu** - Export program opens the active path as ABB RAPID or SEW MOVI-C text, with Copy, exporter warnings and the exact refusal reason. Robots on a rail remain unsupported; the existing inspector download is also available.
- **Robot path PTP and mixed blending (Commercial)** - IKPath chains now blend joint and mixed linear/joint corners within the target sphere, respect each drive's dynamics and stop with an addressed Problems hint when a configuration or curve check refuses a corner.
- **Robot Jog at the tool tip** - drag the robot's Jog gizmo in World or Tool axes in any viewer mode. The rail stays fixed; Stop, Escape, path start, reset or a controller takeover ends Jog. Jog saves no point or pose.
- **Robot hover menu** - hover a robot for Teach point, Run/Stop and Home, or a path marker for Move robot here and Remove from path, in HMI and the planner including nested placements; document edits follow save access and motion shows its refusal reason.
- **Teach robot points in one step** - capture the current pose and rail position; a robot without a path gets Program1 and its first point in one Undo step and one macro command.
- **Profiled robot positioning** - move to a saved point or Home with the existing synchronized speed, acceleration and jerk profile; Stop and ownership changes end the move without saving a pose.
- **Keep points when removing path membership** - Remove from path retains the scene point and references from other paths; the command accepts keepNode:true.
- **Pallet content from data** - `LoadStack` draws the carton count and article colours from each pallet's MU data, including mixed loads. The DES project library's `StandardPallet` provides a ready-to-use textured Euro pallet; data-driven content currently works in real time, not in a DES run yet.
- **Enable AI with one click** - the AI setup checklist now has an **Enable AI** button. realvirtual CONNECT shows one confirmation dialog for everything it can switch on (the AI window, the consent for AI agents started on this computer, the MCP server), and after **Enable** the tab switches its own AI control on, without a second consent in the browser. The checklist is also in **Settings > AI > Set up AI**, visible before the first consent. Nothing changes without the confirmation in CONNECT, and AI control stays a switch per tab that you can turn off any time.
- **Connect this tab from the AI setup checklist** - on the hosted viewer, where realvirtual CONNECT does not know the page yet, the checklist offers **Connect this tab**. You confirm the AI consent on the card, the tab switches its own AI control on and CONNECT asks once in its tray whether the site may connect; the row reads **Confirm in the CONNECT tray…** while it waits and offers **Try again** after a denial or a timeout. Once the tab is connected, the card says so and shows the MCP address that any AI client on this computer can use. The AI window shows the same button when it is ready but the tab is not connected, so the assistant could not see the scene.
- **Terminal AI clients in the setup checklist** - the checklist shows whether realvirtual CONNECT is registered in Claude Code and Codex, can register it there after a confirmation in CONNECT, and offers the command to copy instead. For Claude Code it also shows whether the CONNECT tools may run without asking.
- **Robot paths blend straight-line corners (Commercial)** - set `EnableBlending` and a `BlendRadius` on a robot target between two straight-line (LIN) moves and the robot rounds the corner without stopping; the target's actions fire when the tool enters the radius. Corners that cannot be blended (collinear, reversal, mixed with point-to-point moves, live-controlled drives, a speed override other than 1) halt as before, and the Problems panel names the reason. Changing the speed override during a blended run brakes the robot within its limits and finishes the path without blending. Without the Commercial feature the Inspector of the target says that blending is not available. Everything runs locally in the browser.
- **Switch between simulation and PLC in the operator panel** - the *SIM* / *PLC* chip at the top of every operator panel is now also the switch: one click changes between the model's own logic and the connected controller, exactly like the button in the top bar, in every workspace including HMI. Without a connected interface, or while the simulation is paused, the chip stays a display and its tooltip says why.
- **Grip several parts at once** - a Grip's new **MaxPickCount** (1 to 64, default 1) lets one pick take up to that many free parts, nearest first, for vacuum grippers that lift a whole layer. With a sensor, candidates are the parts overlapping it; without one, those within **GripRange**. Placing still handles each part on its own, and **DirectlyGrip** is unchanged. The default keeps today's single-part pick.
- **Random source placement** - Sources can vary the lateral position and rotation of generated parts within configurable ranges, with a reproducible seed. Both options are off by default.

**Improved**
- **Large projects open without freezing** - opening or refreshing a folder project now indexes its files in the background, so the viewer stays responsive; reopening a project is about four times faster.
- **MQTT protocol version, login and TLS in the CONNECT dialog** - the MQTT interface dialog sets the protocol version (5.0 stays the default, 3.1.1 for brokers that only speak it), username and password (write-only: leave it empty to keep the stored one) and TLS with an opt-in for self-signed certificates. Needs realvirtual CONNECT 1.12.1.
- **Register CONNECT where you are** - the CONNECT panel, the AI window and the AI settings now show one registration card: type your email, press Register free and confirm the link, all in the same tab. An existing licence key is still one click away, also from the card; a link with `?connect=register` opens the card directly.
- **Planner opens with the simulation stopped** - switching into the planner or opening a document there no longer starts the simulation by itself; press Play when you want it to run.
- **Collision path check looks closer where it matters** - `ik.path.check` now looks more closely between two samples only where the moving arm could reach an obstacle, reports the distance of the moving parts separately (`minGapMovingMm`, with `closest.basis:"moving"`) and no longer relies on a fixed 50 mm threshold that could skip a collision between two samples. The check stays sampled and approximate.
- **AI setup checklist in the order your AI needs it** - the checklist starts with this tab (CONNECT, MCP server, connection, AI control), then lists what the AI window itself needs under **To chat in this window**, and the optional terminal clients last. Rows that cannot be decided yet and offer nothing to do are hidden, and the checklist checks again by itself when you come back to the tab.
- **Struct list drafts** - appending a row in the Inspector preserves drafts in existing rows.
- **Vector fields without a stored value** - the Inspector now shows the standard vector editor with the schema default, unit and declared bounds for `LaserScanner.MountOffset`, `LogicStep_AnimateTransform.PositionOffset`, `LogicStep_AnimateTransform.RotationAxis`, `LogicStep_MaintenanceStep.CameraPosition`, `LogicStep_MaintenanceStep.CameraTarget`, `MachiningVolume.gridResolution`, `MachiningVolume.workpieceSize`, `Rangefinder.MountOffset`, `TransportStopper.Center`, `TransportStopper.Size`, `WebLabel.Offset`, `WebStartLayout.CameraPosition`, `WebStartLayout.CameraTarget`, `Zone.Center` and `Zone.Size`. Opening or leaving an unchanged editor and saving keep the field absent; changing an axis saves the complete vector.
- **Station and Storage in the editor** - Station and Storage are available in the editor's Add Component list before a DES run has loaded the DES feature. Their fields carry units and limits, and the storage strategy is a selection.
- **Robot point editing respects motion ownership** - the editor shows why points are locked during controller motion, path loops and read-only documents; `ik.robot.stop` stops one robot's paths and manual session.
- **Hint at speeds above x1 on PLC models** - when a model has a PLC program and the speed is set above x1, an amber hint next to the speed selector says that higher speeds can break PLC programs in this version, because each simulation step gets longer. Use x1 for PLC models until real time acceleration arrives.
- **AI commands in every build** - `ai.prompt` and `ai.cancel` are known in every build and answer unavailable without the AI window; `ai.prompt` is classified as destructive and requires an updated CONNECT.
- **Snap ports are registered when the scene is complete** - the snap ports of a document are now registered after all placed assets are in the scene, on every load and in every mode. A plugin or script that reads the snap registry right after `model-loaded` must wait for `viewer.whenSceneReady()`; placed assets still register their ports as each one arrives.
- **MU data without a Schema** - `MUData` no longer has the optional `Schema` field; configure `MUData.Data` and `LabelPaths` only. A Schema stored in an older file is ignored on load and removed on save.
- **Operator panel without the small stack light** - the row of tiny lamps next to the *SIM* / *PLC* chip is gone; the status line of the panel says the state in words. Existing panels keep working unchanged, their `stackLight` entries are simply no longer drawn.
- **Straight-line robot moves respect the joint limits (Commercial)** - plain LIN moves of a PLC robot group now keep the joint velocity, acceleration and jerk limits (`JointVelocity`, `JointAcceleration`, `JointJerk`), not only the tool limits. Some moves without blending can therefore take longer than before. The new MotionGroup switch `IgnoreJointDynamicsOnLin` (off by default, takes effect on the next PLC deploy) restores the previous tool-limits-only behaviour.
- **Faster blended corners for PLC robots (Commercial)** - blending now uses separate approach limits for each piece of a corner, so corners are faster; the UR10e example cell runs faster with blending than without. Known limitation: a PTP-LIN-PTP-LIN chain without a straight rest between the corners is about 7 % slower with blending than with halting, and in some other cases blending is still slower than halting at the corner; a fix is planned.
- **Setter-backed enum properties can be edited while the model runs** - enum properties that a component applies through a setter, for example the TCP orientation source of a robot, now take effect immediately when changed in the Inspector instead of only after a reload.

**Fixed**
- **Drive hover positions** - positions and targets preserve their sign and turn count when rotary drive limits are enabled.
- **Robot export IO guidance** - Automatic selection names configured interfaces and explains when their protocols cannot provide robot IO mappings.
- **Unreachable robot points** - Problems suggests moving or reconfiguring points edited in the web, alongside the guidance for Unity exports.
- **UR export preview** - an unidentified or unsupported robot model now explains in plain English why no UR program was generated, while retaining the diagnostic code.
- Saving a Unity-exported model in the browser no longer reports 'verify ToolOffset' for its robots.
- **CONNECT project startup** - choosing or saving the fallback project during startup keeps it selected.
- **Linked browser projects** - a folder whose browser answers slowly is no longer shown as needing to be linked again.
- Robot program export: the orientation of Cartesian targets with a tilted tool was written as the inverse rotation. Positions, joint targets and targets with the tool pointing straight down were correct. Programs exported from targets with a tilted tool change; re-export them.
- **Robot tool offsets** - The ToolOffset field uses TCP-local Unity coordinates in metres. Review older web-rigged offsets using the addressed Problems hint and re-export affected programs.
- Library: FANUC CRX-10iA/L tool offset corrected (it was written in the wrong frame by the old web rig builder)
- **Robot program export with tilted targets** - ABB `robtarget` orientations and SEW `LIN` rotations now use the corrected, composition-preserving coordinate mapping. Tilted targets previously used the inverse rotation, including LIN moves in axis-based exports. Positions, joint targets and tool-down targets keep their previous values. Re-export programs that contain tilted targets.
- **Tool offsets in web-rigged robots** - new web rigs store non-axial tool offsets in TCP-local Unity coordinates, including for rotated TCPs, in the existing metre unit. Existing files are kept unchanged; Problems identifies the RobotIK by its node address and asks users of older web-rigged assets to verify the TCP and explicitly re-rig and save it.
- **Robot hover menu in the planner** - a robot command that needs a running simulation now says "Press Play" instead of failing silently.
- **Registration confirmed without reopening** - while CONNECT Settings is open, after you confirm the registration link, the CONNECT licence section and the connection now update on their own within a few seconds instead of waiting until the window is reopened.
- **Register from the AI setup list** - **Register…** in the AI setup checklist now opens the CONNECT settings at the licence section, ready for your email, instead of a separate page.
- **CONNECT connection guidance** - the connect panel now distinguishes a running CONNECT that does not accept the page (with the origin to copy and add under Allowed origins), denied browser local network access, and an undecided browser permission where CONNECT may also be absent. The undecided case explains how to allow access and keeps the CONNECT download reachable without raising another prompt. Local CONNECT requests do not need `targetAddressSpace` once permission is granted.
- **Drive controls during robot paths** - Jog and Stop now refuse axes of a running IKPath with the path reason in both the UI and AI commands, including when the robot is selected.
- **Backup copies of CONNECT credentials stay out of exports and deliveries** - a project that changed its CONNECT credentials more than once holds `connect/secrets.local.json.bak` with the previous values. The project export, the hosted deploy and the delivery now exclude this file and every other backup or temp copy of a secret file, including CONNECT's random atomic-write helpers. New projects get a `.gitignore` with secret-copy rules only if none exists; existing ignore files stay untouched. If you exported, committed or published such a project before, check for that file and change the credentials.
- **Linked project folders after a Chrome update** - a folder linked before a Chrome update could leave the viewer on 'Starting…' forever because the browser stopped answering for it. The viewer now starts after a short wait, shows the project as locked with a hint, and linking the folder again repairs it. `?noresume=1` starts without reopening the last project.
- **Load unit collisions** - hidden nodes no longer enlarge a load unit's collision body, so a hidden carton source does not affect collisions.
- **DES samples belong to the new simulation time** - KPI rows, statistics rows of experiments, live path traces and script callbacks on time advance now see the clock and the positions of the new time; counters still show the state before the event of that time runs. Before, clock and positions were read one step early, so rates used the previous clock. A callback that schedules with a delay now counts from the new time, and one that schedules into the past gets an error. Clock-based series and KPI values therefore differ from runs recorded before this change.
- **DES links conveyors by their snap ports when a document is opened by link** - opening a document directly by its address in DES mode connected conveyors and stations only by distance, which could link a station back to its own feeder and stall the run. The connections now follow the snap ports, the same as when the document is opened from the running app.
- **Parts delivered into a sink are consumed** - Parts that an indexing conveyor or a robot delivers into a sink are now consumed there; before, the sink kept the first part without counting it and the conveyor or robot then waited for the rest of the run; sink throughput and the number of parts in the system change accordingly in such DES models.
- **Editor saves no run-time signals into the file** - after a model ran in the HMI or in DES, saving it in the Editor no longer writes the signal folders, signal declarations and drives that behaviours create while running, so the next load no longer reports signal collisions or unresolved references. Signals generated by behaviours can only be wired in test mode or in the HMI/planner.
- **AI CLI folder guidance** - when Claude Code or Codex is installed in a folder CONNECT cannot use, the AI setup checklist explains how to move the CLI or configure its path instead of asking for an update. It distinguishes unsupported folder characters from spaces on drives with Windows short names switched off, and uses CONNECT's setup status reason even when the AI window is disabled.
- **A lost project folder says so** - when the files of a linked project folder are gone, saving or opening a document now reports "The project folder is lost or unreachable — re-link it (Projects > Add an existing project folder)" instead of claiming that the single document no longer exists; the same message reaches AI assistants. A document deleted in an intact project keeps its own message.
- **MU data fields** - values and warnings fit the Inspector, and non-empty lists of scalar-valued objects can be edited as tables before Apply. Add row copies the last row's keys with empty values of the same type.
- **MU component geometry** - primitives and other components inside a source template or pre-placed MU retain their own mesh geometry, so it follows the MU when cloned or moved.
- **Turntable waits for a busy next station** - in the discrete-event simulation a turntable in front of a busy station or a full conveyor now holds the part and passes it on as soon as the next station is free, instead of stalling the line.
- **Chain transfer diverts to the free branch** - in the discrete-event simulation a chain transfer now sends a part straight on when the straight output is free, otherwise onto the side branch when that one is free, and holds it only when both are busy, like in the continuous simulation. A part that the next station refuses is no longer dropped; it waits and is passed on as soon as an output frees.
- **Router output is honoured in the discrete-event simulation** - when a turntable or chain transfer sends a part to a chosen output, the part now really goes to that output; before, it could land at another connected component (for example a turntable with two free outputs delivered everything to the first one). Parts still wait for a busy chosen output.
- **CONNECT releases a signal that a provider stops sending** - when a provider stops sending one signal, that signal is now released on its own, even while the same provider keeps sending other signals.
- **Shared PLC signals in signal links** - when several elements map the same PLC signal, an element's live-control state is now derived from who owns that signal instead of being set separately by each element.
- **Signal renames keep live control** - the live-control state of a signal follows a signal rename and its undo; renaming a signal onto a name that still has live-control state is refused.
- **Robot stop before a blended corner stays within the tool speed limit (Commercial)** - a weak `MC_GroupStop` or `MC_GroupHalt` requested shortly before a blended corner no longer exceeds the tool (TCP) speed limit: the robot now brakes on the programmed straight line with the requested deceleration and does not enter the cancelled curve. If that braking would run past the end of the line, it uses stronger braking up to the certified limits or keeps the running profile to the line end, and the Problems panel says so.

## 6.8.3 — 2026-11-20

**New**
- **Plugins take part in a DES run from its first part** - a plugin registers a run preparation (`registerRunPreparation`) that runs before the first generator of every fresh run, and from there subscribes to part spawn and retire events (`onMuSpawned`, `onMuRetired`, each with id and generation), asks for the DES component of a node (`componentKeyFor`) and takes its own saved random stream per purpose (`registerRandomStream`). A run in which a plugin missed its start or left in the middle refuses snapshots with `des-run-incomplete` until the next reset. See *Taking part in a DES run from its first event* in `doc-extending-webviewer.md`.
- **Hide one source** - the new `Source` setting **Hide visuals** (`HideVisuals`) switches off the ghost and the floor marker of that one source in the viewer; the parts it generates stay visible, and the editor still shows the source. Off by default.
- **Embed studio look: quality levels, HDR environment and exposure** - `<rv-embed look="studio">` takes `quality` (`auto`, `full`, `reduced`), `environment` (an `.hdr` image on your own server) and `exposure`. `auto` starts weak devices without shadows and switches a slow device down once. The poster now fades only after the final look has been rendered, and the events `rv-look-ready` and `rv-quality-change` report the state to your page.
- **AI can trace chosen signals and switch debug categories over MCP** - `signal.trace.start` takes `*` patterns, `signal.trace.result` returns each change with old and new value, its source (simulation, PLC, forced, operator, AI) and simulation time, and `debug.setCategories` switches the debug log categories, optionally only for a while. A pill in the top bar shows a running trace; a click stops it. Everything stays in the local browser tab.
- **Transparency** - the `Transparency` component makes a part and its sub-parts semi-transparent while its signal `SignalTransparent` is true, with an adjustable `Opacity`, for example to show the products inside a closed housing or a foil tube. Textures, scrolling prints and lamps keep working; a transparent part lets clicks through to what lies behind it, and saving writes the authored materials, not the transparent state.
- **Web Link** - the `WebLink` component turns a part into a link: one click opens an `http(s)` address in a new tab, a file of the open project (a PDF in the built-in viewer) or a documentation page; other address types are refused. For plugins, the `object-clicked` event and `clickFromHit` now carry `longPress` and `clickCount`.
- **Variants switch placements on and off** - a placed asset carries an `enabled` flag (`AssetReference.enabled`) that a variant can set, so one layout holds several build states. Switching off removes the placed content from the scene and keeps its stored overrides for the next switch-on; the command is `placement.setEnabled`. A switch is refused with `placement-has-external-references` while something outside the placement still points into it, and a variant that cannot be applied completely is rolled back. Plugins are told about removed content through the new viewer event `layout-content-removed` (`root`, `path`). Everything runs locally in the browser, without a cloud service.
- **MU data paths at stations** - `BarcodeReader` and `MUDataWriter` address nested paths such as `order.qty`. Reader output follows the value type; integers publish both `DataInt` and `DataFloat`. Repeated successful reads of the same configured path reset the other Data slots to their neutral values (empty text, zero, false). Reapply clears the remembered path and text while retaining numeric and Bool results, preserving them across Field changes; NoRead also clears text and retains numeric and Bool results. Objects and arrays travel as canonical JSON through `DataText` / `ValueText`: oversized JSON is rejected with `mu-data-subtree-too-long`, never cut. Writer source `SimTime` writes simulation seconds; `TextAs` chooses Text or Json for unknown targets. Plugins can read the same simulation clock through `PluginContext.simulationTime`. Everything runs locally in the browser; data stays with the user, without a cloud service.
- **Robot on a linear track (seventh axis)** - connect a rail Drive to a robot with `ExternalAxis`, choose Fixed or Auto rail positioning, and command PLCopen motion with E1 and seven-value position readback. Inspect rail assignments, target values and Auto weights, or use `ik.robot.setExternalAxis` and `ik.robot.clearExternalAxis`.
- **Commissioning pipeline examples** - Windows CI entry script, GitHub Actions and GitLab JUnit examples, scoped Python and PowerShell REST helpers, and a demo simulation smoke case.
- **MU data documents** - each part carries a JSON document, with path access from scripts, plugins and MCP; data stays on your computer in the local browser. Configure `MUData.Data`, optional `Schema` and `LabelPaths`, search with `mu.data.find`, or use the plugin `muData` facade. Documents allow 4 KB per part; exceeding 12 MB in total reports a warning and keeps writes enabled.
- **One shared CONNECT behind your own web server** - `settings.json` takes `connectUrl` (for example `connect/`, relative to the page or absolute). Every browser of the installation connects to that CONNECT on load without typing an address; an address typed in the CONNECT panel still wins. A gateway behind the page's own proxy path (`https://host/connect`) is reached for live signals at `wss://host/connect/ws`. Everything stays on your own servers.
- **Operator panel links** - application buttons in an operator panel open a window of the viewer.
- **Operator panel zoom** - resize an operator panel window at its corner or side edges; its content zooms with it.
- **AI window: attachments and follow-ups** - attach files and paste images, send follow-ups while the agent works (queued, with delivery chips); a status line, a busy dot and a tab-title marker show that the agent is working.
- **Customer extensions build UI at run time** - `ctx.registerUISlots(...)` returns an unregister function, so an installation-wide extension shows UI only where its data exists.
- **Structured Text JSON type** - read, index and key chains, write, compare and copy JSON values in ST; the CODESYS export refuses it.

**Improved**
- **Register terminal AI clients from Set up AI** - optional Claude Code and Codex rows show CONNECT registration and address warnings, with a registration action when the client's CLI is found and copyable commands as a fallback. A missing Claude CLI gets installation instructions, including in community Settings. Registration refreshes the displayed status once. The tool approval is ticked by default in CONNECT's dialog and can be unticked; without it Claude Code asks before each CONNECT tool call, and **Allow without asking…** requests only tool approval. Refusals explain missing or unsupported CLIs, custom entries and linked settings. In an open writable folder project, an explicit action adds or updates CONNECT in the root `.mcp.json`, preserving other settings and servers without changing `project.json`; malformed JSON and invalid UTF-8 stay untouched and appear in Problems. All setup modules load on demand.
- **The AI window always opens and says what is missing** - the AI button now opens the AI window even when the AI is not ready yet. Instead of the input it shows a short checklist (CONNECT running and registered, AI CLI installed and logged in, AI window allowed in CONNECT, AI control in this tab) with the next step for the first missing item, a command to copy where it helps, and **Check again**, which lets realvirtual CONNECT look again without a restart and switches to the input as soon as the AI is ready. A refused `ai.prompt` command also names the next step instead of a raw reason. Everything stays local between the browser and CONNECT on your computer.
- **An empty document opens in the Editor** - opening a document that contains nothing yet, from the Projects dashboard or as the first document of a new project, now takes you straight to the Editor instead of an empty viewer. It applies when the Editor is available and the project is writable; this holds from every mode, the Planner included, and you can switch back yourself; a document that names its own mode opens as before. Opening by AI command, embedded in CONNECT or by link is unchanged.
- **Collisions are visible to AI assistants** - a detected collision now appears in `web_status` (block `collisions` with the colliding parts and their roles), as an entry in the Problems list and as a warning in the log, so an assistant sees it without being asked to check. Details come from `collision.status`, `collision.reset` clears it.
- **Training lock needs a teacher password or link** - the training lock uses the standard Inspector editors and cannot be switched on without a teacher password or link.
- **MU data station behaviour** - A writer now creates a missing key or intermediate container instead of reporting `mu-data-unknown-field`. A reader treats a missing path as normal NoRead without a problem. A `Field` property changed by a runtime script takes effect after `reapplyConfig`; inspector edits already use that lifecycle. The inspector offers path suggestions and validation, type-specific value slots and JSON constant editing, while keeping bound slots visible.
- **CODESYS NVL** - the interface card shows per list how many telegrams were received and sent, the last sender, and a warning when telegrams with a list ID that is not configured arrive.
- The Inspector now groups fields under collapsible headings for BlockageBudget, Chain, ContactProfile, Drive, Drive_FestoFHPP, Drive_ProfidrivePos, Drive_ProportionalValve, DriveTrain, DynamicAxis, Grip, IKPath, IKTarget, KinematicJoint, LocomotionPolicy, MachiningVolume, MechanismPath, MechanismTrajectory, Path, PathBlock, Pipe, ProcessingUnit, Pump, ResourceTank, RibbonDancer, RibbonPath, RibbonRoller, RibbonWinder, SceneCamera, Sensor, SignalConnector, Source, TransportGuided, TransportSurface, WebMuJoCoRegion, WebPhysicsZone, WebStartLayout, WebVisibility, Zone. Field order is unchanged.
- Declared unset values show off/none in standard Inspector editors at the sentinel; set it by typing its value. WebStartLayout edits enforce actual lower bounds while retaining zero as the keep-current sentinel.
- **MU data API** - `mu.data` and `mu.data.set` expose `data`, `path` and `ok` as appropriate to the call. Previous response fields (`fields`, `field`, and the write response `value`) remain available but are deprecated and will be removed in the release after next; the path-read `value` remains supported. Scripts, plugins and MCP calls with `path` may create new top-level keys; writing through the previous single-field form (`field`) still requires a declared field and reports `mu-data-unknown-field`.
- Parametric parts say why their values cannot be changed (viewer, restricted view, generated content).
- The context-menu function *Task for agent...* and the MCP tools `web_prompt_*` and `prompt.list` are removed.

**Fixed**
- PLC Auto rail positioning now uses the RobotIK weights copied at deploy. A rail-only PTP move travels to its target before reporting completion.
- **Hosted links: no welcome dialog after the start document has loaded** - on a hosted customer link the welcome dialog opened once the model had loaded, although it is switched off there. The same reset also dropped the embedded state, so a page embedded in a frame showed the mode switcher again after a model change. Both now hold for the whole session.
- Signal value changes no longer fill the debug log unless the signal debug category is enabled.
- **DES reset during a running event batch** - a reset triggered while an event batch is running (by an action, a listener or a hook) now stops the old event loop immediately instead of continuing with the events of the new run.
- Picking on meshes with interleaved vertex positions hits the real triangles.
- A lost connection keeps the model in PLC mode for every interface.
- Saving keeps an unchanged image with the bytes it was loaded with.
- Moving geometry is no longer handed to the picking worker (buffer resize errors).

## 6.8.2 — 2026-11-18

**Improved**
- **Full application from an embedded twin** - the full viewer accepts a camera in the link (`#cam=px,py,pz,tx,ty,tz`) and opens the same model at that view after its start layout, so a website embed can hand its current view over to the full application.
- **PLC mode survives a lost connection** - when the connection to the controller drops, the controller stops or an interface reports stale data, the model stays in PLC mode (shown as *PLC · connection lost*): the virtual PLC stays off and the outputs keep their last values. The controller takes over again with its next write; the model returns to simulation only when you switch it. This applies to every interface.
- **CODESYS NVL: export the lists from the model** - **Export .gvl…** at the CODESYS NVL interface writes two CODESYS list files from the PLC signals of the open model: the PLC outputs as the sender list, the PLC inputs as the receiver list, with list identifier, port, interval and target address. Optionally it creates the same lists and signal addresses in the interface, so model, CONNECT and controller use one layout. Types BOOL, DINT, REAL and LREAL; the AI command is `connect.nvlExport`.

**Fixed**
- **USD menu** - opening the USD menu no longer crashes the interface when a model is open.

## 6.8.1 — 2026-11-17

**New**
- `web_component_schema` returns field groups, visibility conditions, unset values, machine-readable `fieldRules` and `visibility: "code"` for registered visibility logic. Cross-field rules are not yet enforced by MCP write commands.
- **Automated commissioning tests** - test scopes, signal forces and faults, MU spawning and wait commands, with a `test.run` runner and report plus PLCTest failure texts.
- **Test runs in headless mode** - the headless viewer accepts test runs from realvirtual CONNECT (`--headless --run-tests`), returns the full report and reverts everything the run set. Such a run is limited to actions up to the signal class and does not depend on the *AI control* setting; the headless tab still offers no AI tools.
- **Scoped signal forcing** - `signal.force`, `signal.unforce` and `signal.unforceAll` release forces booked in a test scope when it ends, without releasing a human's force; the read command `test.scope.status` reports scope status.
- Added `test.fault.set` / `test.fault.clear`: Community stuck faults; Frozen/Inverted/Delayed/Bouncing through the training feature.
- Add MU listing and scoped spawning from existing Sources, with engine rollback and synchronous pagehide cleanup.
- **PalletYard** – yard size, buffer slots, station rates and station on/off, shipping and battery thresholds are component fields, editable in the Inspector and in variants.
- **Robot on a linear rail (7th axis)** - the new `ExternalAxis` component assigns a linear rail drive to a robot; `IKTarget` stores the rail value (`ExternalAxisMode`, `ExternalAxisPos`) and `IKPath` moves joints and rail together: PTP on one profile with a common arrival, LIN with the tool tip on the straight line while the rail travels. Stored values play back without a solver. Robots without a rail are unchanged.

**Improved**
- **Deleting a CONNECT interface** always works, with or without an open project document. If the project file cannot be updated, the interface is still deleted on CONNECT and the panel shows a notice instead of an error.
- **CODESYS NVL lists** - each list is a compact block with labelled fields and a size summary (bytes, variables, telegrams) instead of a wide table; the `.gvl` import previews the list as an aligned summary with a signal table.
- The Inspector shows or hides Primitive, SignalFault, Scenario and MotionGroup fields by declared conditions. Tube and BlockageBudget cross-field rules come from the schema, and field rejections use the same text as write commands.
- **PalletYard** – no separate planning window; edit its values in the Inspector and in variants.
- **PalletYard saved scenarios** – former planning values are retained but no longer applied; the Problems panel reports them.
- **MU data stations** – `BarcodeReader` and `MUDataWriter` use the `Sensor` on their own node when the `Sensor` reference is empty; a reference that is set but does not resolve is reported instead of falling back. The inspector shows the schema description as tooltip, groups the station fields (collapsible), offers the declared MU data names for `Field`, shows `Constant` as number, switch or text by the target type and hides what the chosen `Source` does not use. The new command `muData.clearSelfSensorReferences` clears explicit references to the sensor on the own node in one undo step.
- **Read-only notice** - the line *Read-only. Live commissioning runs in ...* now appears only after this tab tried to write and was refused, and it has a close button (Escape works too). It stays closed until the holder changes or a new write is refused.
- `editor.setField` and `component.setFields`, including MCP calls, now fully reject values outside field limits (minimum/maximum, exclusive minimum, integers, allowed values, disallowed null, and list subfields). Cross-field rules are not yet enforced by these write commands. Recorded macros that set an invalid value fail on replay.
- **String limits in schema fields** - `pattern`, `minLength` and `maxLength` from the component schema are now enforced for text fields. `component.setFields`, `editor.setField`, macro replay, the Inspector and the struct editor reject a violating value with the same reason, for example *Starts with a letter or underscore, then letters, digits or underscores* for a `MUData` field name. A macro that wrote such a value is now rejected. `web_component_schema` lists the limits per field and `itemFields` for lists.
- **Invalid stored text values are reported** - a file that already holds a violating text value still loads unchanged; the Problems panel lists it (`schema-value-invalid`) and the Inspector shows the reason at the field. A list with an invalid entry refuses any change until one write repairs the whole list. If two or more entries of one list are invalid, the Inspector cannot repair them one by one: set the complete corrected list with `component.setFields` (also by AI).
- **Simulation reset** - the reset-done signal now pulses after every reset, whether it was triggered by a signal, the operator panel or the toolbar.
- **Drive limits** - `Lower Limit`, `Upper Limit` and `Jump To Lower Limit On Upper Limit` appear in the Inspector as soon as *Use Limits* is switched on.

**Fixed**
- The direct MQTT interface in the browser connects again: connecting failed with "connectAsync is not a function" because the MQTT library exposes its connect function only on the default export.
- Two transport surfaces that share one material no longer show the belt movement of the other; each scrolls its own texture.
- A CODESYS NVL interface no longer offers the SEW symbol table import or *Browse*.

**Internal**
- `web_component_schema` reports `advanced: true`; nine existing fields are marked for advanced tuning or debugging. The Inspector does not yet show them differently.
- Lazy `rv-odt.ui.json` metadata now includes visibility conditions, unset values and cross-field rules.

## 6.8.0 — 2026-11-16

**New**
- **Motion targets overlay (Commercial)** - enable **Motion targets** to see robot targets programmed in Structured Text, with instance names, PTP/LIN labels, command status and a TCP trail. Off by default; collected targets can also be read with `motion.group.targets`.
- **Test scopes** - scaffolding for automated testing with `test.scope.begin` and `test.scope.end`, safely reverting booked changes.
- **Performance level Realtime** - a third gateway performance level next to Low and High: a worker clock drives the simulation at 250 steps per second independent of the frame rate, so PLC signals are applied within a few milliseconds. The step steps down to 100 or 60 Hz with a Problems message when the model cannot hold it. Best in a visible Chrome or Edge tab.
- **PLCopen motion for robots (Commercial)** – a motion group can drive a robot: set the group `Kind` to Robot, reference the `RobotIK` and command it from Structured Text with point-to-point moves (`MC_MoveDirectAbsolute`) and straight moves with orientation (`MC_MoveLinearAbsolute`). New blocks `MC_AddAxisToGroup`, `MC_MoveDirectAbsolute`, `MC_GroupHalt` and `MC_GroupReadPosition`, position arrays, the enums `MC_BUFFER_MODE` and `MC_COORD_SYSTEM` and the error codes `16#800B` to `16#8010`. The robot takes the nearest solution; rotary axes only.
- **Blending between PLCopen motion moves (Commercial)** – `MC_MoveLinearAbsolute` and `MC_MoveDirectAbsolute` pass a corner without stopping: set `TransitionVelocity`, `TransitionMode = mcTMCornerDistance` and the corner distance `TransitionParameter[0]` on the buffered successor. Straight-line, point-to-point and mixed pairs are blended on robot and Cartesian groups; where no transition is possible the group stops at the corner as before and the Problems panel says why.
- **PLCopen motion in DES (Commercial)** – the motion blocks of the virtual PLC now run in discrete-event simulation, robot groups with point-to-point and linear moves included, and Structured Text programs with arrays are DES-suitable. A DES snapshot taken during a move continues it identically after the restore.
- **AI-generated geometry** – commercial parametric blueprints build scene objects such as pallets, cartons and illuminated buttons, with a transient preview, measured report, isolated six-view image and one-step Accept/undo.
- **Open in editor** – a document in the project view has an **Open in editor** entry in its context menu and in the detail pane; it opens the document directly in the asset editor. Agents use the command `document.openInEditor`.
- **Generated labels** – text, Code 128 and small square DataMatrix labels are embedded in saved GLBs. Lamp parts expose the existing bindable signal slot.
- **Wait for simulation time** – the read command `sim.waitTime` waits the requested `simSeconds` of simulation time (with a wall-clock safety timeout) and is the building block for scripted commissioning tests.
- **Suggest an improvement** – the **Report a problem** dialog can also send a suggestion: a switch at the top chooses between a problem and a suggestion. A suggestion contains your note, your e-mail address and the version numbers; the diagnostic log and the license ID are left out unless you tick **Include diagnostic log**, which is also available for a problem report. realvirtual runs locally on your machine; only the report itself is sent to realvirtual. Needs a CONNECT with suggestion support; the switch is hidden on older gateways.

**Improved**
- `web_component_schema` now returns field limits (min/max/exclusiveMin/nullable/step/integer/options) and reference targets; six SignalConnector, ContactProfile and LocomotionPolicy fields are now integers in the schema.
- The CONNECT command **Set viewer service** is now **Set headless mode**.
- **CONNECT write seats** - a seat obtained by takeover is protected from another takeover for 60 seconds; the panel shows the remaining time and enables Take over again when it ends.
- **AI in several tabs at once** - every tab connected to CONNECT is addressable by its own agent: `web_tab_list` lists the tabs with id, project, document and write seat, every `web_*` tool takes an optional `tab`, and the *AI control* switch applies per tab. Settings > AI shows "This tab" with its id, and the write-seat line names the tab that holds the seat. Reading and modelling in further tabs needs no write seat.
- **Quieter write-seat notice** - a second tab on the same CONNECT shows a calm status line ("Read-only. Live commissioning runs in ... since 14:32.") instead of the yellow banner. The banner appears only after an action you triggered (a button, a force, a signal command from you or the AI) is refused, and commands that write to the controller answer `WRITE_SEAT_IN_USE` with the holder.
- **Always allow local agents** - one CONNECT tray switch gives the AI-panel consent for every tab CONNECT serves on that machine; AI control still switches the agent off.
- **Parametric Inspector** – every parameter sits on one row; drag its name to change the value (Shift for fine steps), with the range and default in the value tooltip. Newly generated geometry no longer carries a CADLink component.
- **Realtime clock** - compatible CONNECT gateways supply the 4 ms clock over the signal connection, keeping Realtime cadence when the tab is hidden or the window is minimized. Missing ticks automatically fall back to the worker timer; clock status shows the active source.
- **Parametric Inspector** – a collapsed read-only rule-code view shows the hash and line count and can copy the complete source.
- **AI help** – a geometry decision table, draft/correct/accept guide and executable pallet, carton and illuminated-button recipes explain the supported workflow and privacy rule.

**Fixed**
- Saving in the editor shortly after opening a document could write a part with invalid geometry; saving now waits for background preparation and refuses to write invalid geometry.
- About dialog did not open when CONNECT licence acceptance was taken over
- Asset editor: a draft that cannot be restored no longer locks the editor. A dialog names the reason and offers to discard the draft and open the saved file, or to cancel and keep the draft
- Asset editor: the floor and long parts are no longer cut off after an edit changed the size of the model (regenerated parametric part, import, move)
- Projects open and live connections work on a page served over plain http
- Pallets set down on the floor no longer show up as unsupported parts, and switching to DES clears open unsupported-part cards.

**Internal**
- Customer deliveries include a guarded production viewer in `realvirtual-web-dist/` for CONNECT local-build serving, with build provenance and Git LFS rules for binary assets.
- Blueprint validation, resource budgets and versioned hashes support reproducible generation through the existing sandbox and optional commercial executor. Material declarations are hashed; library colour/texture resolution is not yet implemented.

## 6.7.7 — 2026-11-13

**New**
- **Training scenarios** – a Scenario component with teacher and student mode: scenarios inject signal faults, lock the view for students and open through a teacher link or password. Student write access is refused and the training key is removed from the address bar.
- **IO modules** – new IO module component and an IO modules window with an LED per channel; modules can be generated from the existing signals.
- **Primitive** – new Primitive component: create simple shapes and a conveyor block preset from **Add > Primitive** in the editor; the Inspector shows rows per shape and string suggestions; belt timing works without a mesh.
- **Report a problem** – a button sends a diagnostics report (including the e-mail you enter) to support; the privacy notice says so.
- **Settings** – grouped side navigation, a search over all settings, new groups for Stereo 3D and Features; the Settings panel loads on demand.
- **Thumbnails** – regenerate project thumbnails from the tree, folder, cards, detail pane, multi-selection and the header menu.
- **CONNECT panel** – a Response time section (signal chain measurement, loop probe) and a selectable gateway performance level.
- CONNECT shows a dismissible notice above the viewer when another tab controls the gateway, with the holder, take over and panel actions.
- **CONNECT panel – CODESYS NVL (UDP)** (Beta) – set up CODESYS network variable lists on a UDP interface: pick the framing, edit the lists (ID, direction, pack, interval, on change, timeout) and import the signals from a CODESYS `*.gvl` export with **Import .gvl…**. Needs a CONNECT with NVL support.
- CONNECT write seats: a second tab on the same model shows live values read-only and can take over the write seat
- **CONNECT panel** – Yaskawa Motoman and Stäubli robot interfaces (Beta) in **Add Interface**, with their settings forms. Interface types in beta carry a Beta badge in the list.
- **CONNECT panel** – ROS 2 (rosbridge) interface (Beta) in **Add Interface**, with a settings form for the rosbridge URL, token, topics (message type, mode, unit mode, publish interval) and services.
- **CONNECT panel** – the TwinCAT interface has a **String encoding** setting for STRING and WSTRING signals.
- **Zone** – new **Detect mode** *At stop* with a **Detect window** reports a part at a stopper only while its leading face is at the stop position, not for its whole length while it overlaps the zone. The default *Overlap* is unchanged.
- **Barcode Reader** – new **Reader kind** (Barcode, DataMatrix, RFID) labels what the reader reads; it does not change the read itself.
- **Editor** – the commands `editor.setTag` (sets a node's tag, one undo step) and `editor.addComponent` (activates the feature of a component that loads on demand) are available to scripts and AI assistants.
- **AI assistants** – new commissioning commands: press an operator panel button (`operatorPanel.press`), wait for a signal condition (`sim.waitFor`), read the state of a PLC chain (`plc.chainStatus`) and record a signal trace (`signal.trace`); the direction check of signal reconciliation is stricter.

**Improved**
- **CONNECT panel** – the **Add interface** dialog has a search field (name, vendor, keywords), groups (PLCs, Fieldbus & IT, Robotics, Tracking & simulation), a **Recently used** section and a **?** link to the protocol documentation for each type. Needs a CONNECT with catalog groups for the grouping; older gateways list all types under *Other*.
- **Security** – model bytes and `?scripts` from other origins are no longer trusted silently: untrusted scripts need a consent dialog with grants bound to the script digest; placements inherit the weakest origin of their chain.
- **CONNECT panel** – an expanded interface fills the remaining panel height and only the signal list scrolls.
- **Transport** – the leading-edge transport keeps the minimum gap between posts.
- **Projects** – document commands merge their rows onto the current manifest; library migration never writes into demo projects.
- **Problems panel** – remembers when you close it.
- **Startup** – smaller startup footprint (consent dialog, script editor, Settings, licence and NVL editor load on demand).
- **3D buttons** – Momentary 3D push buttons now stay pressed while held (mouse or touch) and release on let-go, with their timer as minimum pulse, as in Unity.
- **Hosted link without password** – reloading the page keeps the project open: the key of a link-key deploy is kept for the browser tab. A new tab needs the full link again.
- **Hosted link without password** – the link can carry its key as `?k=` instead of `#k=`. Such a link stays complete in the address bar, so bookmarks and the browser history keep it.
- **AI assistants** – the operator panel is fully operable by AI agents: `operatorPanel.press` also presses and releases an emergency stop and runs buttons bound to commands. The AI consent dialog names this reach, warns about machine motion with a real controller attached, and asks again once.
- **CONNECT license dialog** – The licence panel shows the CONNECT licence product and which features an interface licence does not include.
- **CONNECT license dialog** – A rejected license activation now says why: the seat is in use on another computer (with its name and activation date), the seat-change limit is reached, or the license is not active. Links lead to the customer portal and to the guide for moving a license. The support address is now info@realvirtual.io.
- **CONNECT** – the default local CONNECT address shown in the CONNECT window, the settings and the AI bridge is now `127.0.0.1:5100` instead of `localhost:5100`. A saved `localhost` address keeps working.

**Fixed**
- **CONNECT** – values that arrived while a document was still loading are now applied after it opens; the write-drop notice names the write seat.
- **Editor** – only declared authorable components offer on-demand activation; the target node is re-checked after activation.
- **Thumbnails** – the workspace mode is restored after regenerating.
- **Hosted deploys** – source maps are no longer shipped.
- **3D buttons** – A 3D button pulse no longer stays on when switching into a mode without simulation time (editor).

**Internal**
- Simulation clock: the worker clock can drive the simulation loop permanently (clock-primary mode); each subscriber is woken at its own rate and a rate switch keeps the remainder. Default behaviour is unchanged.
- Bundle budget re-pins (eager-source-graph, demo-entry-chunk), all announced; source-text guard inventory regenerated; test lock: browser runs are never light, memory budget starts at lock grant.
- Perf: signal hot-path benchmark script; four single-edge leaks into the eager graph closed; public surface of rv-viewer.ts pinned.
- `POST /config/interfaces/{id}/restart` documented; deliver-release hardened (ancestry, linear provenance, dryRunId binding).
- Private: reference baseline entries for the UR10e workcell GLBs, demo-model generators archived (GLB is source).

## 6.7.6 — 2026-11-12

**New**
- **CAD Live (internal preview)** – Mirror SOLIDWORKS assemblies through CONNECT with the realvirtual add-in, alongside SolidCraft. Source selection, remote host settings and transient token input are available in the CAD Live menu; WEB materials, sensors and Drive settings survive updates.
- **MU data** – MUs can carry typed data fields (Text, Int, Float, Bool), defined by the new **MU Data** component on the MU template. **MU Data Writer** writes a field at a station sensor (constant, signal, counter or pattern), and **Barcode Reader** reads it back to the PLC with a configurable read time and no-read rate (Busy, ReadOK, NoRead, value outputs). Values appear as 3D labels (Settings > Visual > **Show MU data labels**) and in the inspector; scripts and MCP can read and set them. Continuous simulation only; in a DES run the components stay inactive and the Problems panel says so.
- **Bundled demo projects** – Demo projects shipped with the viewer appear in the Projects list under **Bundled** and open directly in the app. The Laser Welding station is now its own bundled project, including a second variant driven by PLCopen Structured Text; old links to it keep working.
- **Open in planner** – The library catalogue offers **Open in planner** links per part, per library and in the header; they open the viewer's layout planner with that part or library shown.
- **Drive Follow Position** – new **Home Position**, **Work Position** and **Position Tolerance** fields give InHome/InWork feedback, an optional **Enable** interlock gates motion, and the speed may be signed. Empty fields keep the previous behaviour.
- **CONNECT interfaces** – an interface can be removed or reconnected from the CONNECT panel and through commands (`connect.interfaceRemove`, `connect.interfaceReconnect`); removing it also deletes its entry in the CONNECT configuration file.
- **Signals** – after a PLC reset or a reconnect, the model's input values are written to the PLC again automatically (write resync; PLCSIM Advanced, S7 and OPC UA with CONNECT 1.10.2), with an echo guard so values are not bounced back.
- **Hosted links without password** – a hosted deploy can carry its key entirely in the link, so recipients open it without a password dialog.

**Improved**
- **Signals** – plant-internal signals (PLC outputs written by model logic that keeps running next to an external PLC) are never mapped to the external PLC: auto-fill skips them and binding them is refused with the writer named.
- **Signals** – after a reconnect the viewer keeps the last valid values until the provider snapshot has arrived, and falls back to live values after 30 s if none arrives.
- **Simulation clock** – a hybrid clock from a background worker, with a background setting, keeps the simulation running when the tab is in the background; physics, recording, DES fast-forward and fleets follow the simulation step. A load meter shows the simulation load, and the Problems panel reports when the browser actually paused or froze the tab.
- **Editor** – **Separate by connected part** now works on multi-material meshes; each part keeps only the material slots it uses.
- **Editor** – multi-material meshes are batched for every material slot, with no minimum group size.
- **Performance** – multi-material meshes load and bake as fast as separate meshes.
- **SpaceMouse** – in Fly mode the device axes map physically (push forward to fly forward); a new **Zoom direction** setting chooses the Orbit zoom axis.
- **CONNECT panel** – the interface on/off control is a coloured box: green when on, red when off, amber while connecting.

**Fixed**
- **Drop detection** – a part seated in a fixture pocket or resting flush on a thick plate no longer raises a false "Unsupported part" warning.
- **Simulation clock** – "Simulation paused by the browser" is no longer reported when a visible tab only stalls briefly (loading, baking, switching documents).
- **Editor** – multi-material meshes are drawn correctly in the asset editor.
- **Projects** – `?model=` and `?doc=` links to models that moved into a bundled project still open them.

**Internal**
- Share links: chunked end-to-end encryption core, encrypted share flow and script trust for the shared main document; customer extension seam (`@rv-ext`) with stub fallback and guide; hosted link-key deploy tooling and register doctor support; planner entry routing and `library.reveal` command; `web_status` moves the clock status to the render/full detail; MU lifecycle hooks in the engine core; MuJoCo 4.0 pin and rod/attach spike; demo projects staged from Private with dev-only pruning; demo and project model updates with their reference baselines; bundle-size pins and test fixes after the merges.

## 6.7.5 — 2026-11-10

**New**
- **Share a model** – Share a model by link from the toolbar: enter your e-mail, accept the versioned terms, and the recipient opens it in a view-only viewer. You get an info mail with a delete link; shared models up to 500 MB, no GLB download for recipients. The setting **Enable model sharing** switches the feature on or off.
- **Online library (Beta)** – Hosted libraries can be attached from the attach dialog, and the online library is the default reference. Badges show whether a part is Built-in, Online or from a Source; the info card and tiles show the part licence, and part details appear in the tooltip.
- **Simulation Reset** – The new **Simulation Reset** component resets the scene on a signal edge; operator panel command buttons can run any registered command, for example a reset.
- **Failure indication** – Failed elements show a red blinking outline.
- **Sensor** – **Precise Timing** detects parts between two simulation steps (swept detection); off by default.
- **Robots** – SCARA robots (4 axes) are solved by RobotIK; robot paths reference their robot by address and live in the project; a placed robot lands on its mounting origin.
- **AAS** – the hover tooltip and the AAS mode badge show the manufacturer name and order code.
- **Transport Stopper** – new option **Push**: a moving stopper box pushes the parts it moves into instead of only stopping them — for chain dogs and pusher plates. Parts touching ahead are pushed along, a dog that dips below the part lets go, and a part pushed into a fixed obstacle shows a warning in the Problems panel.
- **Chain** – components on the element template that support it (the Transport Stopper) now ride on every chain element, and on every part a Source spawns, so a chain conveyor with dogs needs one stopper on the template. Chain elements are posed before transport, so pushed parts sit flush at their dog.
- **Drive Texture Scrolling** – new component that scrolls the texture of the meshes under its node by the position of a referenced drive, for example printed film running through a machine. It only animates the picture and carries no parts, so parts are no longer forced to ride on top of the film.
- **PLC (Structured Text) (Commercial)** – More imported ST runs directly: CASE ranges, multiple-name declarations, pragmas, typed and based literals, `fb.IN :=`, `CONTINUE`, `VAR_TEMP`, and RETAIN/PERSISTENT accepted with information messages; `TO_<T>`, `MOVE`, `MUL_TIME`, `DIV_TIME` and `**` extend calculations.
- **PLC (Structured Text) (Commercial)** – Integer and bit-string types from SINT through LWORD with bit access, TYPE/ENUM and named watch values; VAR_GLOBAL lists share internal `PLC/GVL/...` signals. AT declarations accept address syntax and direction, bind by name and report an information message.
- **PLC (Structured Text) (Commercial)** – DES check D6 marks unanalysed constructs or incomplete analysis as not DES-ready; ordinary ST compilation remains available.

**Improved**
- **PLC (Structured Text) (Commercial)** – INT/DINT now wrap on overflow as on an IEC PLC; integer calculations through 32-bit types use 32-bit intermediates. Based literals wider than the target type now produce a compiler error. All PLC outputs write through an identified writer per program occurrence.
- **Robots** – more accurate inverse kinematics: drive offsets and flange orientation as in Unity, stable ±180° solutions and atomic joint limits; jogging an axis held by a running program is refused with a reason.
- **Performance** – saving in the editor and the transport simulation are noticeably faster on large models.
- **CONNECT panel** – Beckhoff TwinCAT interfaces have a PLC IP address field for the route of the embedded AMS router.
- **Signals** – a signal can be renamed directly from its inspector card.
- **Library** – hosted libraries group the project tree by collection.

**Fixed**
- **Motion (Commercial)** – a simulation reset restores the initial setpoints of axes with feedback; a reconnect no longer faults an axis that is moving locally.
- **Robots** – creating a robot path for a robot placed at the layout root works again.
- **Editor** – renaming the open project document from its card renames both the entry and the file.
- **Editor** – adding, undoing or redoing a component with scrolling textures no longer saves the scrolled state: exported scenes keep the authored materials.
- **Simulation** – resetting or clearing the simulation works on viewers without texture scrolling.
- **Start layout** – no windows are opened on small screens.
- **Inspector** – rows no longer jump when a tooltip appears.
- **DES experiments (Commercial)** – the live clock is no longer used as an experiment base, and an open live run is no longer reported as failed.
- **PLC (Commercial)** – PLC writers keep their identity in every setup; LREAL values show with the right format in the watch list.

**Internal**
- Bundle-size pins, performance bench scripts, share server and mail relay, tutorial recorder file inputs (CAD import takes can fill a file chooser), test fixes after the merges.

## 6.7.4 — 2026-11-09

**Fixed**
- **CONNECT** – An unregistered CONNECT gateway no longer leaves you at a dead end: CONNECT Settings shows the License section with the free registration even when the connection is refused, and realvirtual WEB reconnects on its own once the license is active.

## 6.7.3 — 2026-11-09

**New**
- **Demo** – New demo **Delta Picker (PLCopen motion, SEW drives)**: a 3-axis delta robot programmed with PLCopen motion in Structured Text, SEW CMP40S servo motors with live motor torque in the **Axis Forces** window, an operator panel with speed override and an assumptions note, and the SEW manual linked from the motors. It replaces the Autonox DELTA demo.
- **Start layout** – the new **Start Layout** component (`WebStartLayout`) defines how a model opens: which windows are shown and where, the camera view and mode, and whether the simulation runs. The Delta Picker demo opens with the PLC editor, Axis Forces and the operator panel already in place.
- **Demo** – the use-case links of the public demo jump straight into the model: the scene loads behind the terms dialog and goes live as soon as you accept. Use cases can set the arrival view (`view=iso|top|front|back|left|right|home`).
- **Library** – new parts **realvirtual Chocolate Dark** and **Milk** (Food): flow-wrapped chocolate bars as movable units with a source and collider.
- **Library** – the Loading Gantry is now a parametric family (static-height default), with a demo model of two gantries with different variants and pallet lines.
- **Parametric families** – a placed parametric family opens in its own window: change its parameters with sliders, see the result live while you drag, and commit on release. Pending rows are applied with one **Stop & apply**. The window opens from four entry points (hover menu, context menu, hierarchy, Layout Planner).
- **Hover menu** – a stationary hover menu in the toolbar replaces the old action tooltip; features can add their own entries.
- **Simulation performance** – the simulation clock turns amber or red with a warning icon when the simulation cannot keep up with real time; hover the clock for real-time factor, tick load and lost time. `web_status` reports the same values.
- **Live axis forces (Commercial)** – a rolling window shows the forces and motor torques of the axes of a running mechanism, with a time span selector and persistent zoom with **Reset zoom**.
- **PLC (Structured Text) (Commercial)** – IEC standard functions, own `FUNCTION` and `FUNCTION_BLOCK` definitions, shared PLC libraries and the PLCopen motion function blocks (`MC_*`) on motion groups and axes, with S-curve motion and trapezoid fallback. The `plc` help guide lists the built-in functions.
- **Sound (Commercial)** – drive sounds can play recorded clips (looping and one-shots) from a generic clip library, a **CoastDown** option (Auto / Full / Off) for the motor brake sound, and a new **Sound Event** component plays a sound on a signal edge, with volume, minimum interval and preview in the inspector.
- **Mesh stretch and cut (Commercial)** – new components extrude a strand of material (for example foil or bags) and cut it, with a print that scrolls along the strand.
- **Operator panel** – quiet guidance notes (`notes[]`) below the devices.
- **Sink** – new `Delete` output slot (Unity parity).
- **Connections** – **Add connection** is available as a command and menu entry; the connections section appears only for models with connections.
- **CONNECT panel** – Adding the first CONNECT interface to a model asks whether to save the configuration in the project (**Save in project**) or only on the gateway (**Keep only on CONNECT**).
- **CONNECT panel** – Linking a CONNECT configuration to a model works with any CONNECT: the configuration is loaded when the model opens and every save goes back into the project file. The panel shows the file and whether it is saved.
- **CONNECT** – one browser tab controls CONNECT at a time; a second tab that finds CONNECT in use says so and offers **Retry**.

**Improved**
- **CONNECT panel** – reworked layout: neutral gateway header, the configuration block on top, two-line interface rows with a power icon to enable or disable each interface, a clear **SEW UDP** entry with an import-first empty state, signal mapping with an **Addresses** menu, labelled filters and a **Bridges** menu. Read-only projects show the configuration without save offers or red errors.
- **CONNECT panel** – If the gateway holds a different configuration than the model's file, you choose **Load from file**, **Keep gateway and save to file** or **Cancel**. Read-only and hosted projects load the configuration and say that changes are not saved.
- **Signal rename** – the rename is only reported as complete when the model's CONNECT file was written too.
- **Operator panel** – rows support alignment (also vertical), dividers and section titles, with validation, a JSON schema and a snippet in the editor; readouts can smooth jittering values (`smoothingMs`); the panel loads on demand.
- **Texture scroll** – scroll axis, tiling and still faces can be set; printed textures stay frozen on cloned parts.
- **Signals** – hovering a signal-link badge shows the link as a tooltip; the signal-link window title is the element name.
- **Tooltips** – appear after 500 ms and are no longer hoverable, so they never block the target; the volume popover stays open while you drag its slider.
- **Help** – Help opens the documentation page for the open panel or the selected component; the selected component outranks a plugin topic.
- **Mechanism** – a drive speed step no longer resets the mechanism, and entered masses are no longer treated as estimates.
- **Viewer** – closing a viewer releases its WebGL context.
- **Hosted projects (Commercial)** – the encrypted link can optionally carry the password (`&pw=`) so the recipient skips the prompt; the deploy command prints it only with `--link-with-password`.

**Fixed**
- **CONNECT** – the model keeps following live PLC values after the first import while a tab owns CONNECT.
- **CONNECT** – a configuration change refused because another tab controls CONNECT says so; read-only projects no longer offer *Save in project* and the save-location dialog explains why.
- **CONNECT** – leaving a model stops its CONNECT interfaces; a model without configuration no longer takes over the previous model's interfaces; a gateway configuration that is not the model's is no longer silently replaced when the model opens.
- **CONNECT panel** – Saving a Beckhoff ADS interface works again; rejected saves now show an error. Adding an interface from the **Add interface** dialog, Edit, the Bridge dialog and the SEW UDP import no longer fails with "No viewer".
- **Demo** – the DES demo link in the feature overview opens the public Pallet Yard model.
- **Parametric families** – **Stop & apply** pauses the simulation before it resets, so applied values are no longer lost; after a placement is rebuilt, the selection and the open window stay on the rebuilt part; a family inside a placed asset is read-only in the editor; duplicating a family (Ctrl+D) gives the generated nodes the ids of the new family.
- **Physics** – the collider of a moving unit sits at its geometry instead of the pivot.
- **Inspector** – references stored in address form or untyped no longer crash the HMI root; a strictly positive bound reads "> 0"; render internals (batching chunks, bake counters) only show with the **Render Internals** developer switch.
- **Signals** – the level seed at binding time applies only to slots that declare an edge base.
- **Operator panel** – clearing a model also clears its operator-panel problems.
- **Context menu** – entries with an input field show their label, icon and help text.
- **Library** – a missing library reports "Library not found" with the address instead of a generic parse error.
- **Start layout** – a model's start layout also applies when no MCP bridge is connected, and an empty group isolation no longer leaves a stale isolation in place.
- **Demo** – Laser Welding: the index lifts raise the pallet, the gripper FG03 works on its own signals and the laser-mark beam has a neutral material name.

**Internal**
- **Test runs** – `with-test-lock` honours a `VITEST_MAX_WORKERS` the caller passes and prints a warning whenever the worker count differs from the budget. `RV_TEST_MAX_WORKERS` still wins.
- Eager bundle ratchet re-pinned; parametric, operator-panel and connections UI modules are lazy.
- Architecture contracts: inspector and field editors contract added.
- Demo content: the flow-wrapper demo model was restructured (stations, one signal tree, drive sounds, delta pick-and-place, live axis forces).

## 6.7.2 — 2026-11-06

**New**
- **Layout Planner** – **Align** tool in the planner toolbar: pick a corner on a placement and a corner on any other geometry, including the main model, and the placement moves so the corners meet. Per-axis switches (height stays by default), an offset in metres, a preview line, one Undo step; snap-connected chains move along in chain mode.
- **Stats window** – parts can be coloured by watertightness, and a **Random** colour mode gives every part its own hue.

**Fixed**
- **Asset editor** – the in-place test run works for documents whose display name differs from the model root name, and forces recorded during the test run are kept after **Stop**. If restoring the document after a test run fails, the Problems panel says so.
- **Chains** – chain elements created at runtime move with their chain again (the drive ran, but the chain stood still).

**Internal**
- STEP import: experimental `test` tessellation preset (0.6 mm / 1.05 rad); CONNECT imports CAD without Draco compression.
- Architecture contracts: node-identity rule 13 (display names are never identity), bake-picking rule 15 (`pickDetailed` as the one documented gate-order exception).
- New Problems code `editor-test-restore-failed`; prod demo smoke gained an editor test-run journey.

## 6.7.1 — 2026-11-06

**New**
- DES snapshots: running robot IK paths (point-to-point, linear and waiting segments) are saved and continue exactly after loading.

**Improved**
- **MCP** – the old tool names that answered `MOVED` for one release are gone and are now unknown tools; use `web_execute` / `web_query` (`web_commands` lists the commands).

**Fixed**
- Replay recordings keep their start and status signals after a model is saved in the browser and reopened.
- Fleet: an AGV waiting behind a broken-down AGV no longer reports a wait timeout; the wait names the broken vehicle.
- AI scene access now follows the configured CONNECT address and port instead of always using port 5100.
- Animated USD export and Isaac Sim live sync no longer write sensor beams and detection boxes or the
  runtime screen of a camera display into the USD stage; showing or hiding them no longer restarts the
  live sync.
- CONNECT signals: OPC UA variables of type `Boolean` (for example from a CODESYS controller) now
  bind as Bool instead of Float, so edge-triggered logic such as a gripper release works again.
  When a controller signal is bound or mapped onto a model signal, the model signal's type and
  direction apply; **Fill addresses** offers **Retype to model** for a CONNECT signal configured
  differently.

**Internal**
- Hosted libraries: internal tooling sets up the CDN storage and pull zone for
  hosted libraries idempotently (`--dry-run` only reads), and publishes a
  library project to it. Binaries go under content-hash paths and `project.json` last; the script
  checks the project identity, never deletes and ends with a CORS and cache smoke test.

## 6.7.0 — 2026-11-05

**New**
- Record the running simulation as an animated USD file (.usdz) from the USD menu, live or
  for a set duration in deterministic mode, at 24, 30 or 60 fps with Blender compatible visibility
  (Commercial).
- PLC editor: DES-suitability check — lines that never settle in event-driven DES are marked (DES:), affected programs show "not DES-ready", and experiment batches refuse them.
- Ray-traced render mode (Commercial, Beta): with the WebGPU backend, the render-mode menu offers
  **Ray traced** for interactive lighting with bounced light, reflections, transparency and soft
  shadows that refines while the view is still.
- Projects dashboard: select several documents at once; cards show the document's open mode, and the
  detail pane shows a preview card.
- DES experiments (Commercial): blocked runs are marked in the experiment matrix, with the blockage
  findings of each run.

**Improved**
- The USD menu in the left activity bar groups USD files (export, import, apply realvirtual data),
  animation recording and Isaac Sim live sync, with a short description for each entry. Export modes
  explain what they write and why a mode is unavailable; the export dialog counts placements without geometry.
- Animated USD export and Isaac Sim live sync handle baked parts with millions of vertices
  by writing oversized parts in smaller pieces.
- A library document edited with Edit in library loads its parts from that library everywhere:
  reloads, test runs, descending into a part and the hierarchy's open link no longer pick up a
  document of the open project that shares its name. A part of a library that is still loading
  shows as loading and appears once the library is ready.
- Old placements that name a project document by its path keep working after the document is
  renamed, and are saved by the document's id from now on. Files saved now need realvirtual WEB
  6.6 or newer to open their library parts; older viewers show them as missing.
- Copy into project keeps the copy's parts and its thumbnail; saving in Edit in library refreshes
  the library card's thumbnail.
- Orphaned signal bindings are no longer moved to another node by name; rebind them manually.
- DES: LogicSteps run on simulation events instead of the render frame (a delay ends exactly at its
  time, waits react to the signal change), so a model with LogicSteps runs the same in every DES
  speed mode, can run experiment batches and can be saved and restored as a snapshot. Sequences that
  cannot run on events (a repeating sequence without any waiting step) are listed in Problems.
- DES: grippers and zones are part of the snapshot, and a blocking GripPick/GripPlace step no longer
  prevents saving one. A gripper or zone that holds a part still refuses the snapshot with its
  address. A pick, place or source-generate signal that pulses within one DES time step is listed
  in Problems (`des-zero-time-pulse`): grippers and classic sources do not run in DES mode yet.
- DES: the virtual PLC runs event-driven — a program scans when a signal it reads changes, when one of
  its timers (TON/TOF/TP) runs out or right after its own change, instead of once per render frame. A
  model with ST programs runs the same in every DES speed mode and can run experiment batches; only
  programs that are not DES-ready are refused. A program that never settles is stopped with an error
  and listed in Problems (`des-settle-overflow`).
- DES: a model with ST programs can be saved and restored as a snapshot. Program variables, function
  block states and running timers are part of it, so the run continues exactly as without the cut.
  While a program is still being deployed, saving and loading wait for it or are refused
  (`des-snapshot-plc-pending`).
- Collision detection works on the same structure as picking and loads only when a model uses it;
  collision and unsupported-part messages show in every mode, and OK on an unsupported-part message
  removes the part.
- The documents button and the AAS mode appear only in the operating views.

**Fixed**
- DES experiments: a live run on the older random-number version kept no checkpoints when the project
  saved its experiment metadata first; the checkpoints are now stored again.
- Animated USD export and Isaac Sim live sync stop with a clear message showing the estimated
  size and browser limit when the file would be too large.
- DES: RobotHandling counted each output twice; throughput and KPIs of models with RobotHandling were
  doubled. Experiment results recorded before this fix are not comparable.
- A signal binding whose stored target no longer exists stays empty and is listed in Problems
  instead of silently binding to a signal with the same name.
- FMU models: a drive or LogicStep linked to an FMU signal (for example the ball height of the
  FMU demo) moves again; the link was reported as "Reference not found" and stayed empty.
- DES: after an experiment batch the next run starts with your own end time and warm-up again,
  not with those of the last experiment run, also after a reset.
- DES: end time, warm-up and seed set right after loading or resetting a scene (`des.setEnd`,
  `des.seed.set`, clock window) wait for the load instead of being refused.
- DES experiments (Commercial): changing the end time or warm-up of the live simulation no longer
  marks experiment results as "stale: base changed"; existing results stay valid.
- DES experiments (Commercial): an open live run (for example one with autosave checkpoints) no
  longer shows its column as "stale: failed".
- Resetting the simulation now also resets the internal run state of drive behaviors (for example
  destination, start and speed commands of Drive_DestinationMotor, Drive_Speed and
  Drive_ContinousDestination), so a reset no longer keeps a previous target or command.
- A logic sequence that jumps or loops without any waiting step no longer freezes the viewer; it is
  stopped after 10,000 instant steps and reported in Problems (`logic-instant-loop`).
- DES: setting the end time, warm-up or seed during a run (`des.setEnd`, clock window) no longer
  stops checkpoint autosave and snapshots with "model changed since run start".
- DES checkpoints (Commercial): a Fast Forward over several autosave intervals keeps a checkpoint
  at every interval (up to **keep**) instead of only the first one, and the checkpoints are listed
  under the live run, also when an earlier run used the same seed.
- Saving or exporting right after unbinding a signal no longer writes the old binding into the file.
- Measuring, annotations and dragging in the planner pick the same part that hover highlights.
- STEP import: the minimal and ultra-low quality presets keep large circles round.

**Internal**
- DES experiment results recorded since 5fff25b2 in scenes where `des.setEnd` created a
  run-configuration holder show as "base changed" once; re-run them.

## 6.6.0 — 2026-11-04

**New**
- SEW MOVI-C (UDP): CONNECT offers it in the interface list (UDP with the SEW defaults), and every
  UDP card imports a SEW symbol table in the browser; a re-import replaces the signals and keeps
  the connection settings.
- DES experiment manager (Commercial): plan, run and compare experiment matrices in their own
  window; the public demo stays available for evaluation and non-commercial use.
- DES commands for AI/MCP: create, duplicate, rename and delete experiment columns, set experiment
  values, read and set the DES seed, and live checkpoints (experiment and checkpoint commands are
  part of the Commercial experiment manager).
- Signal Connector component: connects signals with conversion (copy, int/bool, bit from/to word,
  scale, invert) and checks fan-in, cycles, width and direction. It loads on demand, so models
  without it do not pay for it.
- Stereo 3D (Commercial, Beta): side-by-side stereo rendering.
- 3D display walls (Commercial, Beta): off-axis viewports with head tracking, set up and edited in
  Settings > Stereo 3D, with projector and "2 people stereo" templates.
- Flystick navigation (Commercial, Beta): the Flystick drives the existing viewer functions,
  including ray clicks and dragging parts.
- SpaceMouse navigation via WebHID, with its own settings tab.
- Libraries as projects: the realvirtual library and your own libraries are projects; edit a
  library document in place or copy it into your project, attach libraries by id, and repair an
  unavailable library from the Problems panel.
- Drop detection reports parts that fall off while being carried (switchable in Settings), and
  conveyors set supported parts down on horizontal surfaces; the vertical reach is set per
  transport surface.
- Public demo terms: evaluation and non-commercial use.

**Improved**
- Layout Planner and Guided maintenance are stable; the Beta label is gone.
- DES: stability and memory fixes — a run after Reset starts like the first run, the experiment
  window no longer re-renders on every run or poll, and invalid commands fail clearly.
- Virtual PLC (Structured Text): IEC operator precedence, EXIT/RETURN, `=>` output parameters,
  bitwise logic and shifts, initial values, VAR CONSTANT and RV_FirstScan; the supported language
  scope is documented.
- SolidCraft live link: AI control of SolidCraft is a setting (off by default), moved designs are
  confirmed before they are applied, and reconnects after save/reopen are robust.
- Settings keep one ordered tab list and reopen on the last tab.
- Smaller start bundle: drop detection no longer pulls in the full component schema.
- Documentation updated for the new features.

**Fixed**
- Switching from continuous simulation to DES resets progress tracking, so the snapshot taken
  afterwards is correct.
- 3D scene buttons react to a click on the button cap.
- Flystick: a ray drag no longer starts a second gesture, and a ray click on a chart filters by
  the element that was hit.
- Section/clipping tool releases its materials and forgets removed placements.
- Boolean variant fields accept "true"/"false".
- The development build no longer fills the browser's User Timing buffer.

**Internal**
- Tier changes (plan-2215): Stereo 3D, display walls and Flystick moved from Preview to the
  commercial tier as Beta; SpaceMouse stays in the core. The fleet control / PalletYard forklift
  logic stays open source (AGPL) — not part of the commercial cut.
- DES experiment manager cut out of the public tree into the commercial module (plan-2211, ADR-054);
  KPI definitions and the Experiments button stay in the core.
- New DES commands: `des.seed.get/set`, commercial `des.checkpoint.*`, experiment column / cell
  value commands (plan-2208b).
- SignalConnector lazy-loaded with its own release-gate guards and signal-conversion drift test
  (plan-2227); eager-source-graph ratchet re-pinned several times.
- Stress harness for `/stresstest`.
- Contracts renamed `doc-*` → `contract-*`; node-identity and bake-picking contracts split.

## 6.5.4 — 2026-11-03

**New**
- Model-Scripts run on the DES clock: in a discrete-event run they receive sink arrivals
  (`self.sink(path).on`), are carried through snapshots and continuation, and their frame hooks
  only update the display.
- PalletYard demo: ShippingMonitor script and a "Late shipments" KPI.
- Robot commands for AI/MCP: run, stop and check a robot path, move the TCP, set a target's grip
  (`ik.*` commands), plus a "robot" help topic.
- Asset library: Loading Gantry in Pallet Handling.
- AI clicks can be switched off in the toolbar; the AI then acts without simulated pointer clicks.
- Scripts of the bundled demo project run without the `?scripts` switch.
- Share shows the upload limits before you upload.
- The public demo and the commercial development workspace ask once for consent to the terms of
  use.

**Improved**
- The viewer keeps working when the browser blocks local storage (private windows, strict site
  settings).

**Fixed**
- Drill-in on a project-library placement in the asset editor works again, also after a page
  reload.
- Model content can no longer inject prototype keys.
- A deployed project reads its DES experiment archive only when it declares one (no more 404).
- DES: deterministic MU ids and correct snapshots with pending MU retirements.

**Internal**
- AxisCorrection removed from WEB IK; `perf:des --script`.

## 6.5.3 — 2026-11-02

**New**
- DES experiment manager: "+ Add KPI" defines your own KPIs. A KPI can be a component property
  (picked like "+ Add property", or a name pattern summed over matching components), a value a
  script publishes, or a predefined component metric such as utilization, breakdown or traffic-stop
  share over a name pattern (mean, sum, min or max).
- Property and script KPIs are evaluated as a counter (change over the measured time, optionally
  per hour) or as a state (time-weighted mean, maximum or end value). The kind is proposed from the
  field name and can be switched. The warm-up period is always excluded.
- Runs recorded before a KPI existed say "needs a rerun" instead of showing a value; deltas are
  coloured by each KPI's better direction.
- Experiment columns carry a description: Base and every variant can be described via the column
  menu (*Edit description…*). The text shows under the column state and does not invalidate
  recorded results.
- The asset library shows preview images.
- PalletYard demo: descriptions for every column and three new KPIs (AGV breakdown share, AGV
  traffic stops, pallets out per hour).
- Bundled with realvirtual CONNECT 1.7.0: offline licence activation for computers without internet
  access, and *Save diagnostics…* in the tray menu, which writes a ZIP for support.

**Improved**
- Public and hosted pages no longer probe a local CONNECT gateway on page load, so visitors no
  longer see the browser's local-network access prompt. The AI panel checks the gateway only once
  CONNECT is connected or when you open the panel or an AI command.
- The "+ Add KPI" property picker offers only numeric fields of the running simulation components
  and runtime counters.
- On document cards, the Bundled chip sits at the bottom-left of the preview with the same look as
  the mode chip; on small cards both labels shorten instead of overflowing.
- MCP: `editor.importCad` also imports FBX, USD and DXF files, through the same import path as the
  import dialog.

**Fixed**
- Run all started right after editing *Stop at* or *Measure after* now runs with the new values;
  before, the click could be lost and every column turned stale with "run length changed".
- *Stop at* and *Measure after* are locked while a batch or snapshot runs, instead of accepting an
  edit that was then dropped.
- A *Measure after* that is not shorter than *Stop at* is refused with a message next to the
  fields, and the run buttons say why they are blocked.
- Column descriptions, and their removal, survive a reload.
- A difference that displays as 0.0 is no longer coloured.

**Internal**
- Private test excludes regenerated (ai-prompt-no-local-probe); reference baseline updated
  (PalletYard.glb after the experiment-descriptions fix, SEWStackerCrane project added).
- Import providers declare their file extensions; `editor.importCad` resolves a file without a CAD
  provider through the import provider that claims its extension.
- Experiment manager README wording: the experiment manager is a commercial module.

## 6.5.2 — 2026-11-02

**New**
- DES experiment manager: compare model variants side by side in one table. Base and
  each variant are columns; property rows edit a variant's overrides, KPI rows show the results.
- Replications per column with mean and 95% confidence interval. The difference to Base is computed as a
  paired comparison when runs share their seeds, otherwise with Welch's test; when no comparison is
  possible, the cell says why.
- Time series per run: KPIs recorded over simulation time, shown as bars or over-time charts with a
  confidence band across replications.
- Snapshots: save the state of a running DES model and continue it later with identical results. A
  snapshot remembers its variant column. AGV fleets, scripts, conveyors, turntables and chain transfers
  are included.
- Reproducible random streams: every component and script draws from its own named stream, so the same
  seed gives the same result, also after the model is rebuilt.
- Experiments are saved with the project in writable project folders and travel with a project export.
- PalletYard experiment example in the demo: AGV breakdowns per vehicle, 2, 3 and 4 AGVs, and a variant
  without downtime.
- MCP: `experiment.*` commands let AI assistants run experiments and read results, time series, rows and
  snapshots.
- Floating panels resize from all edges and corners, with a visible corner grip.
- Thumbnails are written into the project on save; the demo documents ship with preview images.
- A library asset shows that it is loading on its first placement.
- `camera.fit` frames nodes into the area that no floating window covers.

**Improved**
- DES core is stable and part of the AGPL Community edition; the Beta label is gone. The experiment
  manager becomes a separate commercial module.
- Run all executes every column in its own variant, restores the scene afterwards and leaves Play
  usable. Models with logic steps, PLC programs or IK paths are refused with a plain-text reason.
- Archived experiment results from earlier versions are shown as "stale" once after the update; rerun
  a column to refresh it.
- The inspector shows the effective variant value; number fields keep a typed value until it is
  confirmed.
- The legacy planning window starts collapsed and is hidden in variant mode.
- Faster DES snapshot capture and time-series recording.
- A deployed PLC program is stored in the model.
- Material assignment paints meshes with material arrays.
- Agent Eye can be collapsed; the folded state is remembered.
- A lamp without an On colour lights in its lens colour.
- The hierarchy Back pill is compact and truncates long names.
- Delivered workspaces carry `NOTICE.md`, `CONTENT-LICENSE.md` and `CONTENT-MANIFEST.md` next to
  `LICENSE`.

**Fixed**
- Resetting a variant field to Base survives a reload.
- Run all no longer leaves a gap between columns in which Play could restart the batch.
- A column reads current again after a successful rerun; an unsaved variant edit is restored after a
  reload.
- Same seed, same result across PalletYard rebuilds; changing the yard size scales the fleet again.
- MU colliders are sized correctly under scaled parents; explicit static colliders no longer form
  invisible walls around MUs.
- A WebOperatorPanel configuration given as a raw object stays usable.
- An editor test run keeps the user camera.
- On document cards, the Bundled badge no longer overlaps the mode chip.
- Running an experiment batch no longer reports spurious 'variant conflicts with the model' problems.
- Signal names are reserved per document; name collisions are resolved after a rename.
- The AI window stays running until the CLI exits.

**Internal**
- DES snapshot contract v4 (participants, persistable fleet timers, behaviour state, continuation harness)
  and RNG v2 named streams (plan-2059, plan-2061).
- Experiment manager V1 phases A–J and experiment commands (plan-2013, plan-2208); performance bisect
  fixes (plan-2063).
- Register-driven customer-name guard for the public tree; bundle-budget re-pins; release staging carries
  the licence files.

## 6.5.1 — 2026-11-01

**New**
- Procedural drive sounds: a Sound component makes a drive audible as an electric motor, pneumatic cylinder
  or hydraulic axis, synthesised in the browser without audio files. A speaker button with a volume
  slider switches it on.
- The password page of encrypted links shows a "Decrypting model file..." step and the heading
  "realvirtual Digital Twin".
- A central statistics hub collects DES results, path traffic, planning key figures and component
  statistics in one window.
- Variant management: create, rename and switch model variants from the toolbar, see the differing
  fields per part, reset a field to the base, and save variants with the document.
- Blockage diagnostics for material flow and AGV fleets: deadlock and stall probes, wait edges and a
  cause chain in the Problems panel, and "Save diagnostics" for a browser log package.
- AI panel: run Claude Code or Codex from the AI entry with the current selection and screenshots,
  and keep several sessions.
- Open the asset behind a placed reference in the same tab with Back and breadcrumb, or in a new tab.
- New material-flow components with Unity parity: guided arc and line conveyors, MU variant switching
  on sensor entry, MU pushers, source destinations and direct gripping on sensor entry.
- CONNECT: offline licence activation, signal configuration written to CONNECT with addresses filled
  from the controller, and address table import.
- Robot paths export as ABB or SEW programs.
- Simulated KPI chips open a trend window of their source.

**Improved**
- DES: seeded randomness for takt sources and downtimes, a finished run continues with one click, and
  runs are reproducible under load.
- Raycast sensors behave like Unity: they hit colliders only and report entries per collider.
- Faster start: the CONNECT panel, path network editing and the planner load on demand.
- The editor keeps placed references baked and keeps instance overrides of placed content on save.
- Toolbar tools are grouped, with flyouts for related tools.
- The user interface is English throughout.

**Fixed**
- The light barriers of the standard demo detect their MUs again.
- A signal badge no longer blanks the HMI.
- Picking stays responsive when a background worker fails; the work finishes inline.

## 6.5.0 — 2026-10-23

**New**
- AI assistants work through a compact command interface: `web_commands` lists the viewer's commands,
  `web_execute` and `web_batch` run them.
- MCP macros: an assistant records its model changes with a reason per step, the macro is saved inside
  the GLB, and any later session can replay it with a report per line.
- Geometry checks for assistants: mesh-exact gap and contact between two parts, also with drives moved
  to given positions, usable as macro assertions.
- A part library reads stroke and moving sub-parts of common pneumatic and electric drives from their
  type code.
- New editor commands: clone a subtree, define a material, reorder children.
- NVIDIA SimReady assets are available as a source in the realvirtual WEB Library: search, preview and
  import them like any other library part, with attribution kept.
- SolidCraft live link: connect to SolidCraft from the activity bar and model CAD next to the viewer.
  Bodies keep stable identities across updates, joints become drives, and settings you changed in WEB
  survive the next CAD update.
- Guided maintenance: author step-by-step procedures in the asset editor, and the machine moves along
  with each step (drives, transforms, signals, transparency, spray effects, saved camera views). The
  standard demo includes a guided coolant nozzle cleaning.
- Parametric part families: define a part once with parameters (stretch, bend, duplicate, nested
  families) and set the parameters per placement in the inspector.
- Path network authoring for AGV layouts: draw path blocks and junctions, drag them from the catalog,
  live validation, and structural edits (sweep, append, split, remove).
- AGVs can drive in reverse, and congestion trace bands show where traffic piles up over time.
- USD export with all realvirtual settings preserved, USD import that reads them back, and a one-way
  USD live link to NVIDIA Isaac Sim / Kit including a downloadable Kit extension.
- DXF import for 2D floor plans as locked layout placements.
- Asset editor statistics: heaviest parts, a per-mesh heatmap and a mesh simplification core that
  reduces triangle counts without moving contact surfaces.
- Robot tools for AI assistants: rig a library robot in one call and author robot paths by pose or by
  joint angles.
- Operator panels gain analog elements, a keyboard legend, an optional compact density, and a window
  that fits its content.
- The public demo opens with a welcome window, and a hosted project can name its start document and
  mode in its project.json.

**Improved**
- References in a saved model point at the part itself, not at its name or place in the tree: renaming,
  moving or re-importing a part no longer breaks drives, signals, kinematics or settings that use it.
- Settings changed inside a placed machine are kept at any nesting depth, and the outer file's value wins.
- Moving a single part inside a placed machine is no longer saved; move the whole placement, or move the
  part in its asset. Older files that moved parts this way open with a notice, and the parts sit where
  their asset puts them.
- GLBs saved by realvirtual WEB can no longer be imported into Unity. Unity exports keep opening in
  realvirtual WEB as before.
- Faster start: the asset editor, DES and other features load only when you first need them, with a
  visible retry if a part fails to load.
- AI control is a switch of its own and no longer tied to the CONNECT channel; the HMI shows both
  separately.
- JT import reads JT 9.5 and JT 8.x files.
- Renaming or moving a part in the asset editor rewrites every reference to it, and a reference audit
  lists broken links in the Problems panel.
- The editor saves the names you typed, refuses duplicate names among siblings, and warns before a
  save would lose a reference.
- Planner, DES material flow and path network share one connection system, so a line connected in
  one place is connected everywhere.
- DES hands material over at its real set-down pose instead of jumping onto the next belt.
- The asset editor has a transform-tool toggle (Move, shortcut T) and a cleaner selection highlight.
- The library catalog search covers all library sources.
- The Problems panel stays closed after you close it until a new or changed entry appears.
- Lower memory use and quicker loading of large models; the Fast preset renders lighter.

**Fixed**
- Robot TCP and IK solving work correctly on baked models and under scaling; IK failures are reported
  instead of being silent.
- Sensor collision boxes and mechanism link masses survive model baking, so sensors and forces work
  on baked models.
- Spawned MUs keep the template's size under a scaled parent.
- Undo and redo through the trash keep the restored part's components.
- A new document asks for its name first; double-clicking a project card opens it reliably.
- Shadows come back after switching render modes on WebGPU.
- A conveyor in DES no longer drops a waiting MU when it starts.
- SolidCraft parts are sized correctly in the planner, and connecting to SolidCraft works from a page
  served by CONNECT.
- The USD live link no longer stops on textures it cannot export.
- Hosted deployments always ship their feature list and no longer probe localhost on page load.

**Internal**
- Raytraced render mode (restricted, beta): G-buffer, temporal resolve, worker-built TLAS.
- MuJoCo locomotion spike: walking robot driven by signals in a real scene.
- 2D interaction zones (Box2D) for dense material flow on conveyors (jam, buffer table, diverter, merge): in development, not active in customer builds.
- Dev toolbar replaces the dev-server banner; agent/CI dev servers never open a browser.
- Test lock: maximum run time, startup limit, GPU test group.
- References stored by node address; edition feature catalog as single source; third-party notices gate enforced in release builds.

## 6.4.3 — 2026-10-15

**Fixed**
- Customer source deliveries no longer stop at their own secret check.

## 6.4.2 — 2026-10-15

**Improved**
- The robot loading screen appears only while the viewer starts; switching scenes stays in the HMI.
- Ambient occlusion on Max Quality is sharp, and the Fast preset renders without it.
- WebGPU rendering is complete: no more grey screen, and picking works.

**Fixed**
- A part held by a gripper no longer lets the parts behind it drive into it on a conveyor.
- The Problems window remembers when you closed it for a model.
- Gizmos draw underneath the HMI panels.

## 6.4.1 — 2026-10-13

**Improved**
- A new loading screen shows a robot cell whose cycle follows the real loading progress.
- PLC programs show a read-only preview of their Structured Text in the Property
  Inspector; a click opens the program in the PLC editor.

**Fixed**
- The viewer starts with the proven startup sequence of 6.3 again; the faster
  startup that shipped with 6.4.0 is withdrawn.

## 6.4.0 — 2026-10-12

**New**
- Virtual PLC (commercial): several Structured Text programs per scene, LogicStep sequences
  convert to ST and can be taken over by a program, an online view with live values and active
  branches, and the RV_SimulationMode system variable.
- Laser Welding Assembly Station demo, controlled entirely by the virtual PLC.
- Record video (commercial): raster download, still images, path-traced cinematic frames with
  look presets and motion blur, optionally with the HMI in the recording; deterministic
  frame-by-frame recording from the command line and over MCP.
- Render modes Unlit / Shaded / Toon (Wireframe in the editor), Max-Quality and Fast presets,
  and a frame rate limit (Off / 30 / 60).
- WebLabel: text in the 3D scene with hover, select and pin; WebError marks in the overlay.
- WebOperatorPanel: an operator panel stored as JSON in the GLB, with a JSON editor.
- Signals: a "Used by" cross-reference list, signal inspector and PLC binding checked against
  the gateway's address rules, a model/gateway reconcile report, model signals created from a
  CONNECT interface, and safe signal rename across model, CONNECT and ST code.
- PLC auto-map from model signals to S7 / PLCSIM interface signals with a match report.
- CONNECT edit forms for eleven more interface types, B&R PVI included.
- Hierarchy filter by component category.
- AASX files linked from the project folder.
- Encrypted share links for GLB files, and hosted project links with a password gate and
  encrypted models.
- AGVs: selectable vehicles with DES statistics and distance control (moving block).
- Commissioning: move and remove workpiece carriers; loads seat in and are placed on carriers.
- Quick Edit: Physics and BoxCollider authoring, and a Groups section under Kinematics with
  hover preview, eye/isolate, rename, dissolve and Add Group (also as MCP tools).
- Editor: wireframe view, lossless GLB weld on import, one-step mesh separate, selection stats.
- Drive_Cylinder valve modes (single- and double-acting).
- H hides and shows the HMI overlay.
- Third-party license notices in every WEB and CONNECT build.

**Improved**
- The view controls at the bottom right are one compact strip.
- STEP imports convert on CONNECT by default, with full assembly colours.
- PLC inputs start with the model's value instead of the type default.
- Writing to a live PLC asks for permission first and shows when no data arrives.
- Hosted pages connect to a local CONNECT and name the cause when that fails.
- Quick Edit: Add Kinematic and Add Group only set the Auto Assign target; the toggle alone
  switches the mode on (Escape turns it off).
- Simulation and commissioning share one engine contract: cylinder feedback on start, NC
  emergency stop, edge waits and a defined I/O state after reset.

**Fixed**
- The HMI no longer crashes on a mode switch, and sensor beams no longer multiply.
- Viewer writes reach signals that CONNECT adds while connected.
- F framing ignores hidden parts.
- AGVs hide the path line they drive over; the scanner field no longer counts as vehicle body.
- DES animations repaint without user input.
- Hosted deploys never publish CAD source files.
- A document draft never shadows a newer document file.
- Open dropdown menus stack above the HMI tiles.

**Internal**
- Agent remote-control start (viewer:agent), prompt queue for coding agents, one GLB container
  reader, one spawn/kill helper, collision MCP tools.

## 6.3.47 — 2026-09-30

**New**
- Zone component: Detect, Block and Hold zones with activation, gizmo and editor handles.
- Layout planner: every placement gets a sibling-unique name.
- Quick Edit: filter, foldout tree and resizable list for the kinematics section.
- Pre-placed MUs and collider-based passive loads; MUs are authorable in the asset editor.
- `web_component_schema` MCP tool with spec-backed authoring rules.
- The camera follows the AI agent's edits while the user is idle.
- Navigation: scale-adaptive wheel zoom, orbit and pan about the point under the
  cursor, touch gestures, zoom-to-cursor as an option; embed viewer navigation parity.
- The CONNECT panel explains what CONNECT is for whenever no gateway is connected.

**Fixed**
- Transport ignores belts on another level for surface pick and accumulation.
- A belt driven backward with DriveTo transports backward.
- Navigation feel restored after the scale fixes.

## 6.3.46 — 2026-09-28

**Fixed**
- Customer deliveries build project plugins that use the viewer core.

## 6.3.45 — 2026-09-28

**New**
- FMU co-simulation: attach an FMI 2.0 FMU to a node, run it through CONNECT after
  a trust confirmation, edit parameters and start values, restart it from a signal.
  Includes a bouncing-ball FMU demo.
- Signal units: signals carry units and bindings convert between them.
- Mechanisms: cartesian paths, a trajectory visualizer (path line, playback marker,
  waypoints) and offline drive sizing with trajectory, inertia override and
  SERVOsoft export.
- Projects dashboard: search the documents of all projects, quick-open type-ahead,
  "Open in new tab".
- Documents remember and restore their last-used mode.
- Seven more drive behaviours; every drive behaviour can be added in the editor.
- Mesh section in the property inspector with baked-geometry details.
- Nested references: referenced assets may contain references of their own.
- Delta robot kinematics model in the demo project; descriptions for all demo and
  library models.
- Build time shown in the version line.

**Improved**
- Property inspector: one value column, a ⋮ menu for component actions (Replace,
  Remove), Jog − | Stop | Jog + as one control, collapsible package details,
  English texts throughout.
- Number fields accept comma or dot as decimal separator.
- Buttons, menus, shortcuts and AI tools share one command system with consistent
  enabled state and reasons.
- Faster, more precise picking and hover on large models; groups no longer cost
  draw calls and can still be hidden and isolated.
- Asset cache verifies file versions and never keeps a missing file.
- Better performance for large layouts with many parts.

**Fixed**
- Typing "9,81" in a number field no longer stores 9.
- FMU section header follows the FMU state.
- Viewer mode shows Play, Pause, Reset and speed again.
- Paths honour the global speed override.
- Follow-position drives keep rendering while they move.
- Snap picker opens only on a click near a marker, not on a drag.
- Reset restarts logic steps.
- Picking imported CAD in the editor works again.
- A failed model preparation is shown as a load error.
- Project thumbnails refresh when a document changes.

## 6.3.44 — 2026-09-17

**Improved**
- bake() is the only render and pick pipeline: BatchedMesh arenas, face-range
  pick tables and proxy highlights are gone
- One placement primitive in the viewer core; planner placements are
  BakedAsset instances with chunk picking and chunk-outline highlight
- Scene-ready contract: placements-materialized event and whenSceneReady(),
  reopened layouts re-instantiate their placed references
- Per-pass frame stats, shared sensor visualisation geometry
- Faster and automatic /dev deploys (build cache, parallel upload, watcher)
- Projects: Add and Locate open the folder instead of suppressing themselves

## 6.3.43 — 2026-09-15

**Improved**
- TransportStopper collider and LogicStep WaitForStopped, wired through the
  LogicStep builder
- Recents as a pinnable flyout off the Projects folder
- Agent eye narrowed to three channels, its monitor panel reworked into a
  shared activity row, with the captured images in an HMI filmstrip
- Editor export fixes: driven nodes export from their home pose, and source
  template materials plus glTF provenance survive an in-place test export
- Energy chain survives sparse CAD tessellation
- Test suite green end to end: node 1547, browser 14623, 0 failures

## 6.3.42 — 2026-09-12

## 6.3.41 — 2026-09-12

## 6.3.38 — 2026-09-08

## 6.3.37 — 2026-09-07

## 6.3.36 — 2026-09-03

## 6.3.34 — 2026-09-01

**New**
- Chain component: the Unity Chain is now available in the web runtime — chain links
  follow a spline path and are moved by a Drive, with GLB round-trip verified against
  real Unity exports (including a vertical-flip parity fix in glTF space).
- Project manifests: every project now ships a real project.json; the glob-based and
  synthetic manifest fallbacks are removed, and the former "published:" identity space
  is folded into the manifest's documents[] list. Old ?scene= links hop to the right
  workspace document.

**Improved**
- README: new "Community Edition vs. Commercial" section, and the public demo's
  free-tier evaluation limits are stated explicitly.

**Fixed**
- GLB fidelity: deduplicated nodes keep their raw glTF name, and loading a model in
  the authoring editor never mutates the GLB hierarchy anymore.
- Layout Planner: layouts adopted from a GLB now behave exactly like natively planned
  scenes — the store survives a reload, snap points register, and placements render
  per object. The planner demo also works on static deployments.
- Embed bundle: React and @mui are kept out of the embed build, shrinking the bundle
  for iframe/embed use.
- Dashboard: the Libraries tree no longer collapses to zero width.
- Staging: the public demo staging keeps the authored demo manifest instead of
  overwriting it with a generated delivery manifest.

**Internal**
- This repository contains the full web runtime and editor with GLB as the import
  format. The commercial converters (STEP, JT, USD, Onshape), the PLC runtime and
  the DES module live outside this tree; src/private-stubs/ stands in for them.
- Type-check the community checkout with `npx tsc --noEmit` (not `npm run typecheck`,
  which requires the private sibling). `npm run deploy` targets realvirtual's own CDN
  and is not a build step.
- Published after passing the public-safety guard, the community precheck
  (tsc + production build + node tests on the staged public tree) and the
  documentation gates.

## 6.3.33 — 2026-09-01

## 6.3.32 — 2026-09-01

## 6.3.31 — 2026-08-28

## 6.3.30 — 2026-08-19

## 6.3.29 — 2026-08-18

## 6.3.28 — 2026-08-15

## 6.3.27 — 2026-08-15

## 6.3.26 — 2026-08-15

## 6.3.25 — 2026-08-15

## 6.3.24 — 2026-08-15

## 6.3.23 — 2026-08-15

## 6.3.22 — 2026-08-15

## 6.3.21 — 2026-08-15

## 6.3.20 — 2026-08-13

## 6.3.19 — 2026-08-12

## 6.3.18 — 2026-08-11

**Improved**
- Lazy-panel tests: the resource timeline is their only witness, and it is a
  fixed-size buffer (250 entries by default). This file's module graph had grown
  to fill it, so the lazy chunk's entry — recorded last, at the one moment that
  mattered — was dropped on arrival. The panels opened and the chunks loaded
  exactly as specified; the tests then spent their full 15 s budget waiting for
  evidence the browser had already discarded, and reported it as a timeout.
  Raised the buffer instead of the timeout: nothing was ever slow.
- Private Node suites: the browser config excludes `tests/**/*.node.test.ts` but
  the include glob also reaches into the private sibling, where the same
  convention went unexcluded — so 11 Node suites were dragged into Chromium and
  died on the first `node:crypto` import. They run, and pass, under
  `npm run test:node`.
- Regenerated `tests/private-dependent-tests.json` (+ the tsconfig exclude
  block): the two FBX tests restored earlier were never added, leaving the
  community-parity guard red.

## 6.3.17 — 2026-08-10

**Improved**
- Autosave data-loss fix (undefined topic in signal mappings) + visible autosave errors
- Inspector bind row for PLC signal nodes (aliased-selection fix)
- Signal chips use full width; hover cards on 3D link badges
- Shiftless chip drag (mouse threshold, touch long-press)
- Drag magnet occlusion check
- Demo scene: machine/robot signals moved onto their machines; 40 signals commented

## 6.3.16 — 2026-08-07
