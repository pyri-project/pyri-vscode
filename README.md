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
