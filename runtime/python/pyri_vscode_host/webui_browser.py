"""The PyRI WebUI shown in VS Code: a subclass of PyriWebUIBrowser that overrides the parts VS Code shows differently
(see the overridable methods of pyri.webui_browser.PyriWebUIBrowser)."""

import js
from pyri.webui_browser import PyriWebUIBrowser

from .js_loader import VSCodeJsLoader


class VSCodeWebUIBrowser(PyriWebUIBrowser):
    def __init__(self, loop, config, vscode):
        # window.pyriVSCodeHost: the extension's callbacks. Set before super().__init__(), which calls
        # create_js_loader().
        self._vscode = vscode
        super().__init__(loop, config)

    def create_js_loader(self):
        return VSCodeJsLoader(self._vscode)

    def install_page_guards(self):
        # There's no page for the user to leave
        pass

    def register_layout_component(self):
        # Each panel in its own VS Code tab instead of Golden Layout (layout.py)
        from .layout import register_vue_components

        return register_vue_components()

    async def hide_loading_screen(self):
        # No loading screen: tell the extension (the status bar shows the connection)
        self._vscode.loaded()

    def show_error(self, title, details, message=None):
        self._vscode.showError(title, details, message)

    async def open_procedure(self, procedure_name, procedure_type):
        # PyRI (Python) procedures open in a text editor (pyri:/procedures/<name>.py), Blockly procedures in the
        # extension's Blockly editor (pyri:/procedures/<name>.blockly)
        self._vscode.openProcedure(procedure_name, procedure_type)
        return True

    async def open_image_editor(self, variable_name):
        # pyri-vision's image editor needs a canvas, which jsdom doesn't have: image globals open in the extension's
        # image editor (extension/image_editor.cjs) instead. pyri-vision's dialogs use this when the core has it
        self._vscode.openImageEditor(variable_name)
        return True

    async def save_file(self, filename, data, mime_type="application/octet-stream"):
        # The extension's save dialog (window.pyriVSCodeHost.saveFile): a file in the workspace or anywhere
        from pyodide.ffi import to_js

        return bool(await self._vscode.saveFile(filename, to_js(bytes(data)), mime_type))

    async def open_file(self, accept=""):
        # The extension's open dialog (window.pyriVSCodeHost.openFile): {name, data} or null
        res = await self._vscode.openFile(accept or "")
        if res is None or getattr(res, "data", None) is None:
            return None
        return str(res.name), res.data.to_bytes()


def create(loop, config):
    return VSCodeWebUIBrowser(loop, config, js.window.pyriVSCodeHost)
