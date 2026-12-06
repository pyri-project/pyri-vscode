# PyRI in VS Code: prototype

A prototype of the "VS Code IDE, PyRI user interface" idea. One shared runtime runs in the VS Code extension host:
Pyodide, plus Vue 2 and BootstrapVue running in a jsdom window. The existing PyRI Python/Vue components run in it
unchanged, and VS Code webviews mirror each panel's DOM (server-side DOM rendering). Lists (procedures, globals,
devices) become native side-bar trees, and procedure source opens in normal VS Code editors.

The PyRI repositories are not modified. Everything here is shims, a bridge API and the extension.

## Status
All planned steps work end to end in a real VS Code (1.149, under Xvfb in podman, with no network) against the
mini sim and pyri-core: the suite in `test/vscode/suite.cjs` passes 20 checks, and was green in 3 runs in a row.
Screenshots are in `docs/screenshots/`.

What you get in VS Code:
- A PyRI activity-bar container with native **Procedures**, **Globals**, **Devices** and **Panels** trees.
  Procedures has New, Run, Copy, Delete and Stop All; Globals has Edit Value; Devices shows status icons and state
  flags, polled every second.
- **PyRI procedures open in a normal text editor** (`pyri:/procedures/<name>.py`), with Run and Stop All in the
  editor title. Saving writes to variable_storage. Sandbox functions get completion, hover and signature help.
- **Globals open as JSON in a normal editor** (`pyri:/globals/<name>.json`). Saving sets the value (string and
  numeric types).
- Procedure output goes to the **PyRI Output channel** and a completion notification. The status bar shows the
  connection and has a Stop All button.
- **Blockly procedures open in a VS Code Blockly editor** (`pyri:/procedures/<name>.blockly`, a custom text
  editor). It's a parallel JS version of the WebUI's Blockly editor, with Blockly running in the webview and PyRI's
  blocks and toolbox from the server. Dirty state, Save, Revert and Undo are VS Code's own; Run saves first.
- The other PyRI panels (Welcome, Jogging, Main program, Cameras, camera viewers, and Devices/Procedures/Globals/
  Output for comparison) open as **editor tabs that mirror the unchanged PyRI components**.
- **Camera viewers** show the live camera in either of two modes (setting `pyri.cameraView`): `mjpeg` (default), an
  `<img>` streaming from a small local MJPEG server, or `pixijs`, PyRI's own PixiJS image view running in the tab. Jogging works from the
  tab: Enable Jog, then holding J1- moves the sim robot, which stops on release.

## Run it
1. Set up the pyri-integration-tests browser image and WebUI static data once:
   `pyri-integration-tests/podman/run_tests.sh --browser`
2. `podman/stack.sh start`: the stack in the pod `pyri-vscode-stack`, with no network.
3. `podman/run_vscode_test.sh`: VS Code + the extension + the suite (screenshots in /tmp/pyri-vscode-test).
   `CAMERA_VIEW=pixijs podman/run_vscode_test.sh` tests the other camera view mode.
   `podman/node.sh node test/camera_mjpeg.mjs` tests the MJPEG stream without VS Code.
   `podman/run_mirror_test.sh` runs the browser-only mirror test.
4. To try it in your desktop VS Code: start a PyRI server on localhost:8000, either your own PyRI or the stack
   with its ports published on 127.0.0.1 (`PUBLISH=1 podman/stack.sh start`), then
   `code --extensionDevelopmentPath=$PWD --user-data-dir=/tmp/pyri-vscode-local` (`npm install` first, in a node
   container; VS Code's own Node runs the extension). Another server: setting `pyri.serverUrl`. If VS Code exits at
   start with EMFILE in its logs, raise `fs.inotify.max_user_instances`.

## Layout
- `extension/extension.cjs`: the extension (plain CommonJS, no build). Trees, the `pyri:` file system, commands,
  status bar, Output channel, sandbox-function language features, and the webview tabs.
- `extension/blockly_editor.cjs` + `media/blockly_editor.js`: the Blockly editor (custom text editor).
- `runtime/pyri_runtime.mjs`: the shared runtime (jsdom + Pyodide + the unchanged PyRI WebUI).
- `runtime/dom_mirror.mjs`, `media/mirror_client.js`: the DOM mirror. `runtime/stylesheets.mjs`: self-contained CSS
  for the webviews.
- `runtime/python/pyri_vscode_shims/`: the only PyRI-facing code. `loader_shim`, `layout_shim`, `editor_shim`
  (procedures open in VS Code editors: `.py` in a text editor, `.blockly` in the Blockly editor),
  `bootstrap` (starts `PyriWebUIBrowser` with the shims), `bridge` (the API for the native UI).
- `podman/stack.sh start|stop|logs`: the PyRI stack (mini sim headless, pyri-core, pyri-webui-server on :8000, sim
  devices added) in the pod `pyri-vscode-stack`, with no network. It reuses the pyri-integration-tests browser image
  and its WebUI static data directory.
- `podman/node.sh <cmd>`: runs a command in a node container inside that pod.
- `spike/`: the step 1 feasibility checks.

## Findings

### Step 1 spike (passed)
- `spike/vue_jsdom.mjs`: Pyodide 314.0.8 in Node 22 with `loadPyodide({jsglobals: jsdomWindow})`. Python
  `import js` sees the jsdom window. Vue 2.7 and BootstrapVue run inside jsdom. An unchanged
  `pyri.webui_browser.vue` `VueComponent` renders, a jsdom `click()` reaches the Python `@vue_method`, and Vue
  re-renders. Objects passed between Pyodide's realm and jsdom's realm caused no trouble.
  Timing: Vue 0.5 s, Pyodide 2.3 s, 17 wheels 3.5 s, mount 1 s.
- `spike/rr_node.mjs`: the Robot Raconteur Pyodide build connects from Node (it uses Node 22's global
  `WebSocket`). `DeviceManagerClient` lists the devices, and the variable_storage client reads a procedure.
- Gotcha: an uncaught PythonError makes Node print Pyodide's 65 KB minified source line and hide the message.
  `node --import ./spike/catch.mjs` prints the error instead.

### Step 2: the full core headless in Node (passed)
`test/headless_core.mjs` starts the unchanged `PyriWebUIBrowser` against the stack with the shims in
`runtime/python/pyri_vscode_shims`:
- `loader_shim.ShimJsLoader` replaces `core.js_loader`, an instance attribute. Classic scripts are fetched and run
  with `window.eval`. Stylesheets aren't loaded in jsdom but recorded for the webviews. Golden Layout's ES module is
  skipped.
- `layout_shim` registers its own `pyri-golden-layout`, with the same API, by overriding
  `golden_layout.register_vue_components`. It has to be installed after `core.init_plugins()`, because
  `golden_layout.py` creates its Vue component at import time and so needs Vue.
- `runtime/pyri_runtime.mjs` does the job of index.html + webui_bootstrap.js: it gets /config and the wheels from
  pyri-webui-server, gives the jsdom window `fetch` and `pyriShowLoadError`, and starts the core.

Result: all 8 default panels (Welcome, Devices, Procedures, Globals, Output, Main program, Jog, Cameras) mount
and render, including the robotics and vision plugins. The core sees all 14 devices, the Devices table
(bootstrap-table) fills, and Jog shows joint data. Startup takes about 3.5 s. The Procedures and Cameras tables
were still empty after 4 s; not yet investigated.

### Step 3: bridge API (passed)
`runtime/python/pyri_vscode_shims/bridge.py` is what the native VS Code UI calls, through the same runtime and the
core's service clients. It covers procedures (list, get, set, new, copy, delete, run, stop all), globals (list, get,
and set for string and numeric types), devices (status and flags from `pyri.webui_browser.util`, like the Devices
panel), and output. `test/bridge.mjs` checks all of them against the stack.
- Output is forwarded by hooking the Output panel's terminal component (`append_output_line(s)`), so there's only
  one sandbox output subscription. It only gets output printed after it subscribes, which happens a few seconds
  after loading.

### Step 4: DOM mirror (passed)
- `runtime/dom_mirror.mjs` (server side) sends a snapshot of a subtree, then incremental ops from a
  MutationObserver: `children` replaces a child list with refs to known nodes plus new serialized nodes; there are
  also `attr`, `text` and `prop` ops. Form control state (value, checked, selectedIndex) is polled every 250 ms,
  because Vue sets it as properties, which MutationObserver doesn't see. Client events are replayed on the jsdom node:
  form state is set first, then a synthetic event of the matching class is dispatched.
- `media/mirror_client.js` (client side, plain script): rebuilds the DOM and forwards click, pointer, input,
  change, key, submit and focus events. It takes pointer capture on pointerdown so the release always arrives, and
  doesn't overwrite a control's value while it has focus.
- `runtime/stylesheets.mjs`: the mirror page has another origin than pyri-webui-server, so FontAwesome's fonts were
  blocked (no CORS). The CSS is now inlined: woff2 fonts and images become data: URIs, and the other font formats
  become empty data: URIs.
- jsdom does no layout, so `clientWidth`/`innerWidth` return a viewport size set by the host (1280x800 by default).
- `podman/run_mirror_test.sh` (Playwright, Chromium, in the pod): the mirrored Devices panel renders (with
  bootstrap-table and icons), and in the mirrored Jog panel, "Enable Jog" plus holding J1+ for 2 s moves the sim
  robot's J1, which stops on release. Screenshots go in /tmp/pyri-vscode-mirror-test.
- The Devices/Procedures/Globals tables use bootstrap-table's card view. That's PyRI's own setting
  (`"cardView": True`), not a mirror problem.

### Steps 5-7: the extension in VS Code (passed)
- The runtime starts in the extension host in about 5 s (the ESM runtime is loaded with dynamic `import()` from the
  CommonJS extension).
- Layout shim placement: panels with a native replacement (Devices, Procedures, Globals, Output) aren't opened as
  tabs, but they're in the Panels tree. Other panels open as tabs when PyRI selects them, or when they're added after
  loading (Golden Layout shows new items itself; `open_blockly_editor_panel` relies on that).
- Editor shim: `procedure_pyri_component.open_pyri_editor_panel` is replaced, so the WebUI's own open paths (the
  Procedures panel, New PyRI procedure) open a VS Code editor.
- Webview tabs aren't kept alive while hidden: the mirror is disposed and rebuilt from a snapshot when the tab is
  shown again. A tab only costs runtime work while it's visible.
- Dialogs, modals and toasts appended to `<body>` are mirrored into one tab: the tab last interacted with (a click
  there moves the overlay mirror to it before the click reaches the runtime, so the dialog it opens shows there).
  When that tab is hidden or closed, the active (else any visible) tab takes them over.
- Bug found and fixed: Vue 2 replaces the mount element `#pyri-webui-browser-app`, so "body minus the app" has to
  look for the layout element (`PyriRuntime.isAppNode`). Before the fix, every tab showed all the panels under a
  modal backdrop.
- A test hook in the webview dispatches DOM events on an element found by its text, so the suite drives the real
  webview → extension → runtime path (no OS-level input in the test).

### Changes from the plan
- **Sandbox functions use the extension's own completion, hover and signature-help providers** (from
  `/sandbox_functions/all_functions.json`), not a generated `.pyi` stub for Pylance. Pylance may not analyze
  documents on a custom `pyri:` scheme, and it can't be installed offline in the test image. A stub (as
  `__builtins__.pyi`) would need the procedures to be real files.
- No `.vsix` yet; the extension runs from the folder (`--extensionDevelopmentPath`).

### Limits found (not fixed)
- ~~Blockly editor~~: fixed by the parallel Blockly editor (below). The mirrored WebUI panel couldn't work: its
  workspace is an `<iframe>` that the Python component drives through the iframe's window.
- ~~Camera viewer~~: works now (below). The Cameras list only fills on "Refresh Table", as in the browser.
- The first-ever VS Code test run had one renderer crash (code 133) in Xvfb. It didn't come back in the next 7
  runs.
- Webview CSS is the WebUI's Bootstrap 4 light theme, so the tabs don't follow VS Code's dark theme.
- ~~Overlays show in every open tab~~: fixed, they show in the tab last interacted with (test: "a dialog shows only
  in the tab it was opened from"). A dialog opened from native UI (a tree command) shows in that tab too.
- All panels share one jsdom viewport size (the active tab's size).

### Blockly editor (passed)
A parallel JS version of the WebUI's Blockly editor (`pyri_blockly_workspace.js` + `procedure_blockly_component.py`),
as a VS Code **custom text editor** for `pyri:/procedures/<name>.blockly`:
- The text document is the procedure's Blockly JSON (`Blockly.serialization.workspaces` format, stored compact like
  the WebUI's Save), so procedures stay compatible with the WebUI and the sandbox compiler. The `pyri:` file system
  stores it in variable_storage like any procedure.
- Blockly runs in the webview: the extension fetches `blockly.min.js`, `blockly_blocks/pyri_blocks.json` and
  `blockly_blocks/toolbox.json` from pyri-webui-server once and puts them in the page (no cross-origin script
  loads). Media (sprites, sounds) loads from the server.
- Sync: non-UI workspace changes are debounced (150 ms) into a whole-document edit. Document changes from outside
  (undo, revert) reload the workspace. After a load, the workspace's own serialization is the baseline, so opening
  doesn't make the document dirty.
- Dark VS Code themes get a dark Blockly theme.
- The editor shim replaces `procedure_blockly_component.open_blockly_editor_panel`, so all of PyRI's open paths
  (and the Procedures tree) use it.
- E2E: open from the tree, 1 block loaded and not dirty; add `print("Hello from Blockly")` in the webview (test
  hook through the normal change listener), document dirty; Run (from the active custom editor) saves, the sandbox
  compiles and prints "Hello from Blockly"; close and reopen loads the 3 blocks back.
- Not done: VS Code's undo reloads the whole workspace (scroll position is lost); Blockly's own Ctrl+Z also works
  inside the webview, and the two undo stacks are separate.

### Camera viewers: mjpeg and pixijs modes (passed)
The vision plugin's camera viewer loads PixiJS and `pyri_image_view.js`, then calls
`PyriImageView.create(container)` → `showImage(jpegBytes)` / `destroy()`. PixiJS needs WebGL, which jsdom doesn't
have, so it failed in the runtime ("HTMLCanvasElement.getContext not implemented"). Now:
- The loader shim skips PixiJS and `pyri_image_view.js` in jsdom, and `runtime/image_view.mjs` installs a stand-in
  `PyriImageView` with the same API. The plugin's Python (camera loop, frame pacing, Save To Global) runs
  unchanged. **The normal PyRI WebUI in a browser is unaffected: it still uses PixiJS.**
- `pyri.cameraView: "mjpeg"` (default): `create()` adds an `<img>` that streams from `runtime/mjpeg_server.mjs`
  (`multipart/x-mixed-replace`, 127.0.0.1, a free port), and `showImage()` publishes the frame. The DOM mirror
  carries the `<img>` to the tab, and the tab's browser plays the stream. `showImage()` resolves when the watching
  clients have taken the frame, or after 200 ms if nobody is watching, which keeps the camera loop paced.
- `pyri.cameraView: "pixijs"`: `create()` adds an empty placeholder (`data-pyri-island`). In the tab,
  `media/image_islands.js` runs PyRI's real `pyri_image_view.js` + PixiJS on the mirrored placeholder (the scripts
  come from the vision wheel in the runtime and the server's deps). `showImage()` sends the frame to the tab that
  shows the panel as a webview message (binary) and resolves when the tab has shown it. The tab's CSP gets
  `'unsafe-eval'` in this mode only: PixiJS v8 generates some shader code with `new Function`.
- Tests: `test/camera_mjpeg.mjs` (Node) reads the stream (about 9-10 fps of 640 px JPEGs), and checks the frame
  changes when a procedure moves the robot. The VS Code suite opens the sim camera's viewer, as the Cameras panel's
  Open Preview does, and checks frames keep arriving in the tab: at 10 fps in both modes (apparently the sim
  camera's rate). PixiJS got WebGL in VS Code under Xvfb (software rendering).
- Not done: the MJPEG server listens on 127.0.0.1 in the extension host, so remote VS Code setups (SSH, containers)
  would need `portMapping` or a forwarded port. The pixijs mode doesn't have that problem.

### VS Code look for the panels
`media/vscode_panel.css` is loaded in the webview tabs after PyRI's stylesheets (the browser WebUI doesn't load it):
the root font size becomes VS Code's UI font size (`--vscode-font-size`, 13px, instead of the browser's 16px), and the
fonts VS Code's. Bootstrap 4 and PyRI's templates size nearly everything in rem, so text, buttons, inputs and spacing
shrink together.

The same file maps Bootstrap's colors to VS Code's theme variables (`--vscode-editor-background`,
`--vscode-button-*`, `--vscode-input-*`, ...), so the panels follow the VS Code theme: dark, light or high
contrast. Primary buttons and the active button of a group (jog speed, joystick mode) are VS Code's button;
secondary and dark buttons its secondary button; success/danger/warning keep Bootstrap's colors. PyRI's dark modal
header/footer band becomes the theme's tab strip color. The suite runs in another theme with
`THEME="Default Light Modern" podman/run_vscode_test.sh` (screenshots 08_light_theme_*).

Known issue: VS Code's window renderer sometimes crashes (code 133) during the "edit, save, reopen" check, about 1
run in 4, in both themes. It's a native crash inside VS Code 1.149 under Xvfb, right after "An unknown error
occurred" from the workbench; rerunning passes. Disabling VS Code's chat (`chat.disableAIFeatures` in the test
profile) seemed to help at first but didn't stop it. Not investigated further.
