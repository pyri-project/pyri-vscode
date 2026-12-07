"""The WebUI host for VS Code (see pyri.webui_browser.host)."""

import js
from pyri.webui_browser.host import WebUIBrowserHost

from .js_loader import VSCodeJsLoader


class VSCodeHost(WebUIBrowserHost):
    def __init__(self, vscode):
        # window.pyriVSCodeHost: the extension's callbacks
        self._vscode = vscode

    def create_js_loader(self):
        return VSCodeJsLoader(self._vscode)

    def register_layout_component(self):
        # Each panel in its own VS Code tab instead of Golden Layout (layout.py)
        from .layout import register_vue_components

        return register_vue_components()

    async def open_procedure(self, core, procedure_name, procedure_type):
        # PyRI (Python) procedures open in a text editor (pyri:/procedures/<name>.py), Blockly procedures in the
        # extension's Blockly editor (pyri:/procedures/<name>.blockly)
        self._vscode.openProcedure(procedure_name, procedure_type)
        return True


def create_host():
    return VSCodeHost(js.window.pyriVSCodeHost)
