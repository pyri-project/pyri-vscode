"""The PyRI WebUI (pyri.webui_browser and its plugins) hosted in a Pyodide runtime in the VS Code extension host, with
a jsdom window instead of a browser page. webui_browser.VSCodeWebUIBrowser, a subclass of PyriWebUIBrowser, shows the
panels in VS Code tabs and opens procedures in VS Code editors.

The extension (runtime/pyri_runtime.mjs) sets window.pyriVSCodeHost, an object with the callbacks this package uses
to tell VS Code about panels, stylesheets, procedures to open, loading and errors."""
