"""Shims that host the unchanged PyRI WebUI (pyri.webui_browser and its plugins) in a Pyodide runtime in the VS Code
extension host, with a jsdom window instead of a browser page.

The host (runtime/pyri_runtime.mjs) sets window.pyriVSCodeHost, an object with callbacks the shims use to tell VS Code
about panels, stylesheets and errors."""
