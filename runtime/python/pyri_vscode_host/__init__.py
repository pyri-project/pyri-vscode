"""The PyRI WebUI (pyri.webui_browser and its plugins) hosted in a Pyodide runtime in the VS Code extension host, with
a jsdom window instead of a browser page. host.VSCodeHost is the WebUI host (pyri.webui_browser.host) that shows the
panels in VS Code tabs and opens procedures in VS Code editors.

The extension (runtime/pyri_runtime.mjs) sets window.pyriVSCodeHost, an object with the callbacks this package uses
to tell VS Code about panels, stylesheets and procedures to open."""
