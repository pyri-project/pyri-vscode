"""Open PyRI (Python) procedures in a normal VS Code text editor (pyri:/procedures/<name>.py) instead of the
WebUI's Monaco editor panel. procedure_list_component imports open_pyri_editor_panel inside its methods, so replacing
the module attribute is enough."""
import js


async def open_pyri_editor_panel(core, procedure_name, parent_panel_id="root"):
    js.window.pyriVSCodeHost.openProcedure(procedure_name)


def install():
    """Call after Vue is loaded: procedure_pyri_component creates its Vue component on import"""
    from pyri.webui_browser.components import procedure_pyri_component
    procedure_pyri_component.open_pyri_editor_panel = open_pyri_editor_panel
