# Embed realvirtual WEB in a website

> **Applies to:** the Community `rv-embed` library, not an iframe of the full HMI or the CONNECT bundled application.
> **API review:** 2026-11-17, including the extension seam and optional commercial variant.

## Build and serve

```bash
npm ci
npm run build:embed
npm run preview:embed
```

Open `http://localhost:4178/test/` for the shipped test page. The build produces
`dist-embed/rv-embed.js`, `chunks/`, `draco/`, the public `vignettes/` model and test
assets. Deploy the entire directory over HTTP(S), preserving its layout. It is
separate from the full application's `dist/` build.

`WebLink` opens http(s) links and project files, including PDFs, in a new tab with `noopener,noreferrer`; documentation slugs keep their existing fallback, while the full viewer uses its built-in PDF viewer and labelled hover tooltip. Before loading a model, a host with project files can call `registerWebLinkHost(createPlainWebLinkHost(() => source))` (both exported by the embed entry), where `source` implements `LinkFileSource.readDocumentUrl`; without a source, relative links resolve to documentation.

The engine resolves Draco relative to its module location. Copying only
`rv-embed.js` breaks dynamic chunks/decoders. Serve JavaScript with a JavaScript
MIME type and WASM as `application/wasm`. Cross-origin modules/models need CORS;
do not open the page with `file://`.

## Custom element

The following page assumes the embed build is hosted at `/embed/`. It uses the
model shipped by that build. Give the element an explicit height.

```html
<rv-embed id="machine"
  src="/embed/vignettes/conveyor-sensor.glb"
  run="manual"
  interactive="orbit-on-click"
  aria-label="Interactive conveyor model"
  style="width: 100%; height: 420px">
</rv-embed>
<button id="start">Start model</button>
<p id="status" role="status">Ready to start</p>
<script type="module">
  import '/embed/rv-embed.js';
  const element = document.querySelector('#machine');
  const status = document.querySelector('#status');
  element.addEventListener('rv-ready', () => { status.textContent = 'Model loaded'; });
  element.addEventListener('rv-error', ({ detail }) => {
    status.textContent = detail.message;
  });
  document.querySelector('#start').addEventListener('click', async () => {
    try { await element.viewer.play(); }
    catch (error) { status.textContent = String(error); }
  });
</script>
```

| Attribute | Behavior |
|---|---|
| `src` | GLB URL; changing it starts a new model lifecycle |
| `poster` | Optional image; fades after the first rendered frame, or after the final studio look is rendered with `look="studio"` |
| `run` | `when-visible` (default) or `manual`; automatic boot waits for visibility and respects reduced-motion preference |
| `interactive` | `none`, `orbit-on-click` (default), `full`, or `drag`; see Interaction modes |
| `background` | CSS color; default `#1a1d21`; `transparent` requests alpha |
| `dpr-cap` | Positive device-pixel-ratio limit; default `1.5` |
| `quality` | `auto` (default), `full`, or `reduced`; unknown values use `auto` and produce one console warning. Observed changes reapply the tier; reduced additionally caps DPR at `min(dpr-cap, 1.0)` |
| `director` | Name of a director script stored in the model |
| `look` | `studio` or empty (default lighting); unknown values use default lighting and produce a console warning |
| `environment` | Optional `.hdr` URL, only with `look="studio"`; empty uses RoomEnvironment. A load error keeps RoomEnvironment, warns once, and fires `rv-look-ready` with `environment:'fallback'` |
| `exposure` | Number, default `1.0`; non-finite values or values outside `0.1..4` use `1.0` and produce one console warning per look application |
| `hide` | Comma-separated authored NodeIds, e.g. `#frame-id,#table-id` |

Wait for `rv-ready` before camera or signal writes. `element.viewer` is a facade
available before loading; the `rv-ready` event's `detail.viewer` is the underlying
`RVEmbedViewer`. They have different API surfaces. `rv-error` supplies a message
and error; director failures can also include step/index/recoverability details.

## Signals, camera and cleanup

```js
// After rv-ready; replace these names with actual signals and full node paths.
const stop = element.viewer.signals.subscribe('SensorOccupied', value => {
  console.log('Sensor:', value);
});
element.viewer.signals.write('ConveyorRun', true);
element.viewer.camera.focus('Machine/Conveyor', { padding: 1.2, durationMs: 400 });
element.viewer.camera.tween({ position: [4, 3, 4], target: [0, 0, 0] }, 600);

// On host component teardown:
stop();
element.viewer.dispose();
element.remove();
```

Signal names are model-specific; `boolean` and `number` values are supported.
Camera positions use scene coordinates; tween durations are milliseconds.
Removing the custom element disposes its lifecycle automatically. Also remove
listeners owned by your host UI when its page/component unmounts.

The custom element manages visibility, hidden tabs, reduced motion, resizing and
multiple instances. Its page-wide manager serializes model loads and grants
simulation ownership to one element at a time; offscreen WebGL contexts can be
recycled. Multiple elements are not independently running simulations.

## Navigation

For `full` and after takeover in `orbit-on-click`, an embed navigates like the
full viewer with its default settings: the wheel zooms toward the surface under
the cursor (never through it), a trackpad pinch toward the surface under the
fingers, a right-drag orbits around the focus point, a middle-drag pans with the
cursor's point on the plane through the focus point staying under the cursor, and
on touch one finger orbits around the focus point while two fingers pinch toward
the surface under their midpoint and pan. The embed offers neither of the full
viewer's two navigation settings (wheel anchor at the view centre, orbit around
the point under the cursor). Near/far follow the
camera every frame, and **F** / **Shift+F** frame the whole scene (an embed has no
selection). Keys act only in the embed whose canvas
has the focus (a click focuses it); several embeds and a full viewer on one page
do not react to each other. There is no orthographic mode in an embed.

## Direct viewer API

Use the custom element for most pages. A direct viewer requires you to manage its
canvas, resize, visibility, simulation and disposal:

```js
import { RVEmbedViewer } from '/embed/rv-embed.js';

const canvas = document.querySelector('canvas');
const viewer = new RVEmbedViewer({ canvas, background: '#1a1d21', dprCap: 1.5 });
try {
  await viewer.loadModel('/embed/vignettes/conveyor-sensor.glb');
  viewer.resize(canvas.clientWidth, canvas.clientHeight);
  viewer.play();
} catch (error) {
  viewer.dispose();
  throw error;
}
// Host teardown: viewer.dispose(). A disposed viewer cannot be reused.
```

**References are placements in the embed too (plan-757 Phase 2b).** A model that
references other assets (`AssetReference` nodes — a saved layout, a machine built
from sub-assemblies) is loaded like in the main viewer: the loader leaves every
reference node empty and the facade's own placement instancer fills it in through
the same recipe, recursively, one bake per asset. `loadModel` resolves only when
the scene is complete (every reference materialised or failed into a labelled
placeholder); the placed drives and signals join the load result the call returns,
the LogicSteps — the placements' and, once the scene is complete, the model's own
(plan-769 Phase 6, so a step addressed into placed content finds its target) — run
in the facade's one logic engine, and `viewer.placementInstancer` exposes the live state (`progress`,
`getBakeStats()`) for diagnostics. The embed has no Problems panel, so a missing
or refused reference is a `console.warn` line. Relative `path`s in a reference
resolve against the containing file's url; ids resolve through the library
sources registered in the page (a `project:` id needs an open project, which an
embed page has not — use a `path` or a library id).

Do not create concurrent independent direct viewers without coordinating engine
registries and loads; the custom-element manager owns that coordination.
The direct viewer offers `pause()`, `resize(width, height)`, `signals`, `camera`
and `director`. Full types are exported from [src/embed/index.ts](src/embed/index.ts).

## Director and scope

`element.viewer.director.run(script)` runs an `RVEmbedDirectorScript`;
`director.stop()` stops it. A named `director` attribute selects model-authored
steps. Use the exported types and [director implementation](src/embed/rv-embed-director.ts)
for the supported camera, signal, overlay and interaction actions; do not pass an
arbitrary animation format. `RVEmbedUIFragments` supports the director's lightweight
UI fragments, not the full React HMI slot system.

The embed facade excludes the full HMI/plugin system, industrial interfaces,
MCP bridge, commercial editor, post-processing and WebGPU. For those workflows,
embed the full application in an iframe or use the full viewer build. See
[Industrial interfaces](doc-webviewer-interface.md) and
[Extending WEB](doc-extending-webviewer.md).

If rendering fails, check WebGL availability, nonzero layout size, `rv-error`, and
model/chunk/decoder requests. Test the production directory at its final base URL.

## Extension seam

`registerEmbedExtension(factory)` registers a factory for a separate extension
instance per viewer and returns an unregister function. Register before loading;
viewers also reconcile registrations made during component activation. This is
an engine lifecycle seam, separate from the full application's plugin/UI system.

```js
import { registerEmbedExtension } from '/embed/rv-embed.js';
const unregister = registerEmbedExtension(() => ({
  onModelLoaded(context) {
    // context: scene, root, registry, signalStore, logicEngine, loadResult, isStale
  },
  onFixedUpdate(dt) { /* PRE; seconds; avoid allocations */ },
  onModelCleared() { /* release model-owned state */ },
  dispose() { /* release instance-owned resources */ },
}));
// Stop registering this factory for future reconciliation:
// unregister();
```

`onBeforeModelLoad()` runs before loading. `onModelLoaded(context)` runs after
placements and LogicSteps are ready; `loadModel()` awaits its promise. Use
`context.isStale()` after asynchronous work to detect replacement/disposal.
`onModelCleared()` precedes model teardown, and `dispose()` ends the instance.
Fixed-step hooks follow the core runner's order (the director ticks first):

```text
Page -> rv-embed -> extension instances
                   |
                   v
 early (LogicSteps) -> PRE  onFixedUpdate
 -> tick (drives/transport) -> SIM  onFixedUpdateSim
 -> late -> POST  onFixedUpdatePost
```

`registerEmbedComponentFeature(type, load)` adds demand loading by component
type, for example `registerEmbedComponentFeature('MyComponent', () =>
import('./my-component.js'))`. The loader activates matching features before
the bake; the loaded module registers its components and, if needed, its
extension factory. This avoids loading a feature for models that do not use it.

## Studio look

Set `look="studio"` on the element. It creates room-environment reflections,
a soft shadow-casting key light fitted to model bounds, a shadow-only ground,
one baked contact-shadow plane, and neutral tone mapping. Background color remains a separate attribute.

`environment="/assets/environments/studio-1k.hdr"` replaces the immediate
RoomEnvironment fallback with an HDR environment. The loader chunk and HDR bytes
are requested only after the first frame with the fallback has rendered. Host the
HDR file yourself; cross-origin files require CORS. `exposure="1.2"` sets the fixed
tone-mapping exposure. A missing exposure uses `1.0`; an empty, non-numeric,
non-finite or out-of-range value uses `1.0` and warns once. Both attributes are
observed: changing either reapplies the studio look. They have no effect without
`look="studio"`. Unknown non-empty `look` values use standard lighting and warn.

Listen for the bubbling, composed `rv-look-ready` event to start a host poster
transition. It fires once per studio look application, after the first completed
render with both the baked contact shadow (when enabled and available) and the final environment:
HDRI when loaded, or RoomEnvironment when no URL was supplied or loading failed
(one warning). Its detail is
`{ quality: 'full' | 'reduced', environment: 'hdri' | 'fallback' }`, reporting
the tier in effect when this event fires. Without `look="studio"` no such
event fires. `rv-ready` still reports model readiness independently of HDR loading.
The element's own `poster` attribute uses this same readiness gate with
`look="studio"`: it stays visible through pending HDR and contact-shadow work,
then fades after the final look has rendered. Failed HDR uses RoomEnvironment;
an unavailable shadow also settles readiness, so either failure still lets the
poster fade. Reduced quality waits for the environment decision and a rendered
frame without waiting for a contact shadow. Without studio lighting, the poster
keeps its first-frame timing. Superseded loads and disposal cancel pending fades.
Studio application waits for the complete model load, including nested placements;
attribute changes during that load use their latest values. A contact-shadow chunk
or bake failure warns once and settles as unavailable. Readiness still waits for
the environment decision and a completed render without the contact shadow; the
event detail remains unchanged.
Model replacement, look clearing, element removal, disposal and context loss
abort pending look work and free stale results. Context restoration reapplies the
requested tone mapping, exposure, environment and current quality tier, loading
the HDR and baking the contact shadow again only in full quality.

`quality="full"` keeps the studio shadow map and baked contact shadow (unless
`contactShadow: false` is explicitly requested), with the attribute's DPR cap.
`quality="reduced"` disables shadow maps and the key light's shadow, skips the
contact-shadow chunk entirely, and caps DPR at `min(dpr-cap, 1.0)`. Both tiers
keep the same environment, tone mapping and exposure.

`quality="auto"` classifies the GPU used by this embed's own WebGL renderer.
Software and integrated GPU classes select reduced; discrete, Apple Silicon
and unknown/undetectable classes select full. Available `navigator.deviceMemory`
of 4 GB or less selects reduced regardless of GPU class. Explicit full/reduced
attributes override both GPU and memory selection.

Auto quality also measures actual completed viewer frames after a one-second
warm-up following `rv-look-ready`. Over two seconds of valid time, fewer than
45 rendered frames per second triggers one downgrade to reduced. Hidden-tab,
paused-view and deliberate scroll-throttling intervals contribute neither time
nor frames. Sampling uses render ticks and lifecycle transitions, creates no
timers, and stops after the decision; there is no automatic step-up. A downgrade
disposes the contact-shadow resources and key-light shadow map while retaining
the environment, tone mapping and exposure, and remains in effect after context
restoration.

A later FPS downgrade emits a bubbling, composed `rv-quality-change` event with
`detail: { quality: 'reduced', reason: 'fps' }`. Use it to observe the tier after
the original `rv-look-ready` event. Explicit quality-attribute changes reapply
the studio look and report its current tier through a new `rv-look-ready`.

The underlying viewer from `rv-ready.detail.viewer` exposes read-only
`viewer.quality` and `viewer.renderedFrames`. The latter increases by one after
each completed viewer render, including forced interactive renders, and never
for skipped frames, render-free simulation steps or offscreen bake/PMREM passes.
Pause suppresses simulation but still permits interactive renders, which count
when executed; exclude paused intervals when measuring FPS. Hidden tabs normally
receive no animation frames; background-clock ticks do not render. The counter
continues across context restoration. Direct users can select a tier through
`new RVEmbedViewer({ quality: 'auto', onQualityChange(detail) { /* observe downgrade */ } })`
or `viewer.setQuality('full')`.

The contact shadow renders the start pose from below once into a 256×256 target,
then blurs it in two separable passes using a second 256×256 target. Its ongoing
cost is one transparent black quad; there are no additional passes or allocations
in the render loop. Simulation waits for this bake so chunk loading cannot move
the model out of its start pose. The shadow stays static during simulation. Its
geometry, material, two targets and blur materials are released with the look.
It is a runtime helper, excluded from camera bounds and all picking; the embed
saves no documents.

The contact-shadow implementation is a separate lazy chunk, requested after the
fallback frame. `RVEmbedStudioOptions.contactShadow` defaults to `true`;
`contactShadow: false` skips both baking and importing that chunk. The element's
studio look uses this default in full quality; reduced quality overrides it to
skip the chunk entirely. This uses the [ContactShadows principle](https://drei.docs.pmnd.rs/staging/contact-shadows)
without adding a dependency.

For custom settings, use the underlying viewer after loading:

```js
element.addEventListener('rv-ready', ({ detail: { viewer } }) => {
  viewer.setStudioLook(true, {
    environmentIntensity: 0.9,
    keyIntensity: 1.32,
    ambientIntensity: 0.12,
    shadowOpacity: 0.22,
    contactShadow: true,
    exposure: 1.0,
    // Optional: environmentUrl: '/assets/environments/studio-1k.hdr',
    toneMapping: 'neutral', // or 'aces'
    keyDirection: [0.45, 1, 0.6],
  });
});
```

These are the defaults. `shadowOpacity` expresses darkness from 0 to 1 for both
the key-light ground shadow and the baked contact shadow;
`keyDirection` points from the model centre toward the key light.
`viewer.setStudioLook(false)` restores default lighting.
`viewer.clearStudioLook()` also releases the look's resources and restores the
environment, lights, renderer tone mapping, exposure and shadow settings that
were active before the look was applied.

## Interaction modes

| Mode | Interaction |
| --- | --- |
| `none` | Navigation disabled |
| `orbit-on-click` | Default; click/tap takes over navigation |
| `full` | Navigation available immediately |
| `drag` | Mouse left/right drag orbits immediately; ordinary wheel scrolls the page; Ctrl/Cmd+wheel or trackpad pinch zooms |

In `drag`, touch initially scrolls the page (`pan-y`). A tap takes over;
subsequent touch gestures navigate the model. After touch takeover, the wheel
also follows normal viewer navigation. Provide a visible zoom hint on the host
page when using `drag`.

## Hiding parts

`hide="#frame-id,#table-id"` accepts only authored NodeIds from
`extras.realvirtual.NodeId` in the GLB. Replace these example IDs with those in
your asset; names, hierarchy paths and generated IDs are not resolved.

The element patches the GLB JSON before loading/baking, setting
`extras.realvirtual.Hidden = true` on matched nodes. The nodes remain in the
hierarchy, preserving mechanism parents and paths. Non-JSON chunks are preserved.
The asset key is the model URL plus `#hide=` and the sorted, unique ID list, so
hidden variants have their own asset identity. Missing IDs produce
`console.warn('[rv-embed] hide: #… not found')`; they are not guessed.
Changing `hide` starts a new lifecycle.

For poster capture in the full viewer, import the public Node ESM helper from
this repository:

```js
import { prepareHeroGlb } from './scripts/hero-prepare-glb.mjs';
const { bytes, applied } = prepareHeroGlb(originalBytes, ['#frame-id', '#table-id']);
// Answer the capture browser's GLB request with bytes, before the viewer loads it.
```

`originalBytes` and `bytes` are `Uint8Array`s. The helper writes nothing to disk,
leaves its input unchanged, and throws with all missing IDs if any requested ID
is absent. It imports the same DOM-free `rv-embed-glb-hide-core.mjs` implementation
that the embed's TypeScript wrapper re-exports; no TypeScript loader is needed
in Node. Non-JSON chunks remain byte-identical.

Poster and live must use the same original model and hide IDs, producing the
same pre-bake hide markers. Keep the original URL plus `hide` on the live element and supply
the helper's patched bytes in memory to the capture browser. A static part can
otherwise merge into a chunk with its neighbours before a later hide could act
on it. Post-bake layer, draw-range or index changes cannot reproduce the same
geometry. The capture-only component transformation below runs on the prepared
bytes before the full viewer bakes them.

The `prepareHeroGlb` option `removeComponents: [{ node: '#display-id', component: 'WebDisplay' }]`
removes an exact component key from that node's `extras.realvirtual` before baking,
for poster captures only (for example, to suppress virtual-camera placeholder text).
Nodes use authored NodeIds with an optional leading `#`, just like hide ids; glTF
names are not accepted. Suffixed keys such as `WebDisplay_1` require an explicit
request. Missing nodes or components throw, and `removed` reports the requested pairs.
The live embed continues to use hide only.

## Prefetched bytes

`RVEmbedElement.setModelData(buffer: ArrayBuffer)` supplies GLB bytes before boot,
avoiding a second download. Keep `src` set: it identifies the asset and resolves
relative references. The same bytes can pass through the `hide` patch.

```js
import '/embed/rv-embed.js';
const response = await fetch('/models/machine.glb');
if (!response.ok) throw new Error(`Model fetch failed: ${response.status}`);
const element = document.createElement('rv-embed');
element.setAttribute('src', '/models/machine.glb');
element.style.height = '420px';
element.setModelData(await response.arrayBuffer());
document.querySelector('#model-slot').append(element);
```

This method supplies bytes; it does not report download progress or restart an
already running model. The direct viewer also accepts prefetched bytes as the
second argument to `loadModel(url, bytes)`.

## rv-embed-pro

**rv-embed-pro is the commercial variant**, included in the Commercial package.
It adds the virtual PLC and mechanisms to the same custom element and public
API. The Community build remains AGPL; the commercial implementation is separate.

```bash
npm run build:embed-pro
```

The build produces `dist-embed-pro/rv-embed-pro.js` with its chunks, decoders,
WASM and third-party notices. Import this entry instead of `rv-embed.js`.
Host the whole directory; the versioned hosted location is
`embed/vX.Y/pro/`, with no Pro `latest` alias. Generated Commercial customer
workspaces also provide `build:embed-pro` for self-hosting. Hosted artifacts
contain compiled code and notices, without TypeScript source or sourcemaps.
See [Embed deployment](doc-deploy.md#embed-library-deployment).

## Full application handoff

Link to the full viewer with the same document and append
`#cam=px,py,pz,tx,ty,tz`: camera position followed by target, in scene coordinates.
For example (replace the document ID with one in your published project):

```html
<a href="https://web.realvirtual.io/demo/?doc=YOUR_DOCUMENT_ID&amp;mode=commissioning&amp;entry=usecase#cam=4,3,4,0,0,0"
   target="_blank" rel="noopener">Open full application</a>
```

Use the underlying viewer from `rv-ready` and concatenate
`viewer.controls.object.position.toArray()` and `viewer.controls.target.toArray()`
to build the fragment. The full viewer applies the six finite
numbers after scene readiness, authored start layout and entry arrival, with no
tween. Invalid fragments are ignored. The link passes a camera pose, not runtime
simulation state; it needs no opener access or cross-window messaging.
