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
