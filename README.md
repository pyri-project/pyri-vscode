# PyRI in VS Code: prototype

A prototype of the "VS Code IDE, PyRI user interface" idea. One shared runtime runs in the VS Code extension host:
Pyodide, plus Vue 2 and BootstrapVue running in a jsdom window. The existing PyRI Python/Vue components run in it
unchanged, and VS Code webviews mirror each panel's DOM (server-side DOM rendering). Lists (procedures, globals,
devices) become native side-bar trees, and procedure source opens in normal VS Code editors.

The PyRI repositories are not modified. Everything here is shims, a bridge API and the extension.

## Layout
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
