"""The VS Code layout: the Vue component that holds the panels instead of pyri.webui_browser.golden_layout's
PyriGoldenLayout, with the same API (add_panel, select_panel, get_panel_pyobj, get_panel_pyobj_wait, layout) and no
Golden Layout.

Each panel renders in its own wrapper element (data-pyri-panel-id), which is the root a VS Code view mirrors. The host
is told about each panel (pyriVSCodeHost.panelAdded / panelSelected) and decides where it goes."""

import json
from typing import TYPE_CHECKING
from pyri.webui_browser.pyri_vue import PyriVue, VueComponent, vue_data, vue_prop, vue_register_component
from pyri.webui_browser.util import to_js2
import js

if TYPE_CHECKING:
    from pyri.webui_browser.golden_layout import PyriGoldenLayoutPanelConfig

_template = """
<div class="pyri-vscode-layout">
    <div v-for="panel in panels" :key="panel.panel_id" :ref="'goldenlayout_vue_panel_wrapper_' + panel.panel_id"
         class="pyri-vscode-panel" :data-pyri-panel-id="panel.panel_id">
      <component :is="panel.component_type" :ref="'goldenlayout_vue_panel_component_' + panel.panel_id"
      :component_info="panel.component_info"/>
    </div>
</div>
"""


# VueComponent is applied in register_vue_components(): it needs Vue, which the plugins load
class PyriVSCodeLayout(PyriVue):
    vue_template = _template

    component_info = vue_prop()

    panels = vue_data(lambda: [])

    def __init__(self):
        super().__init__()
        self.panel_configs = {}

    @property
    def layout(self):
        # Golden Layout's object: nothing uses it outside golden_layout.py
        return None

    async def add_panel(self, panel_config: "PyriGoldenLayoutPanelConfig", parent_panel_id: str = "root"):
        if panel_config.component_type in ("stack", "golden-layout-stack"):
            return
        if panel_config.panel_id in self.panel_configs:
            # Already open (Golden Layout would add a second copy; one view per panel here)
            await self.select_panel(panel_config.panel_id)
            return
        self.panel_configs[panel_config.panel_id] = panel_config
        self.panels.push(to_js2(panel_config._asdict()))
        await self.next_tick()
        await self.get_panel_pyobj_wait(panel_config.panel_id)
        js.window.pyriVSCodeHost.panelAdded(
            json.dumps(
                {
                    "panel_id": panel_config.panel_id,
                    "panel_title": panel_config.panel_title,
                    "component_type": panel_config.component_type,
                    "closeable": panel_config.closeable,
                }
            )
        )

    async def select_panel(self, panel_id: str):
        js.window.pyriVSCodeHost.panelSelected(panel_id)

    def close_panel(self, panel_id: str):
        """The host closed the view of a closeable panel: destroy its component (as closing a Golden Layout tab
        does)"""
        if panel_id not in self.panel_configs:
            return
        del self.panel_configs[panel_id]
        i = self.panels.length - 1
        while i >= 0:
            if self.panels[i].panel_id == panel_id:
                self.panels.splice(i, 1)
            i -= 1

    def get_panel_pyobj(self, panel_id):
        return self.get_ref_pyobj("goldenlayout_vue_panel_component_" + panel_id, 0)

    async def get_panel_pyobj_wait(self, panel_id, timeout=2.5):
        panel_pyobj = await self.get_ref_pyobj_wait(
            "goldenlayout_vue_panel_component_" + panel_id, index=0, timeout=timeout
        )
        if hasattr(panel_pyobj, "wait_core"):
            await panel_pyobj.wait_core(timeout)
        return panel_pyobj

    def get_panel_wrapper(self, panel_id):
        return getattr(self.refs, "goldenlayout_vue_panel_wrapper_" + panel_id)[0]


def register_vue_components():
    """Register the layout component and return its tag name (WebUIBrowserHost.register_layout_component)"""
    VueComponent(PyriVSCodeLayout)
    vue_register_component("pyri-vscode-layout", PyriVSCodeLayout)
    return "pyri-vscode-layout"
