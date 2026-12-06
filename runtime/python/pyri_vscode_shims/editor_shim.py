"""Open procedures in VS Code editors instead of the WebUI's editor panels: PyRI (Python) procedures in a normal text
editor (pyri:/procedures/<name>.py) instead of the Monaco panel, and Blockly procedures in the extension's Blockly
editor (pyri:/procedures/<name>.blockly) instead of the iframe panel. procedure_list_component imports the open
functions inside its methods, so replacing the module attributes is enough."""
import js


async def open_pyri_editor_panel(core, procedure_name, parent_panel_id="root"):
    js.window.pyriVSCodeHost.openProcedure(procedure_name, "pyri")


async def open_blockly_editor_panel(core, procedure_name, parent_panel_id="root"):
    js.window.pyriVSCodeHost.openProcedure(procedure_name, "blockly")


def install():
    """Call after Vue is loaded: procedure_pyri_component creates its Vue component on import"""
    from pyri.webui_browser.components import procedure_pyri_component, procedure_blockly_component
    procedure_pyri_component.open_pyri_editor_panel = open_pyri_editor_panel
    procedure_blockly_component.open_blockly_editor_panel = open_blockly_editor_panel
