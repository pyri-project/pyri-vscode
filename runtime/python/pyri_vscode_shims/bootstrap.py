"""Start the unchanged PyriWebUIBrowser with the shims installed. Used from runtime/pyri_runtime.mjs."""
import asyncio
import json
import js
from RobotRaconteur.Client import RRN, RR

from . import layout_shim, editor_shim
from .loader_shim import ShimJsLoader

core = None


def start(config_json):
    global core
    RRN.SetLogLevelFromString("WARNING")
    RR.SetPythonTracebackPrintExc(True)

    from pyri.webui_browser import PyriWebUIBrowser

    core = PyriWebUIBrowser(asyncio.get_event_loop(), json.loads(config_json))
    core.js_loader = ShimJsLoader(js.window.pyriVSCodeHost)

    # The layout shim needs Vue, which the plugin inits load
    init_plugins = core.init_plugins

    async def init_plugins_then_shims():
        await init_plugins()
        layout_shim.install()
        editor_shim.install()
    core.init_plugins = init_plugins_then_shims
    # run() shows its own errors with pyriShowLoadError (provided by the host)
    core.create_task(core.run())
    return core


def is_loaded():
    return core is not None and core._loaded
