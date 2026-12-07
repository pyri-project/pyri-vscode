"""Start the PyRI WebUI for VS Code (webui_browser.VSCodeWebUIBrowser). Used from runtime/pyri_runtime.mjs."""

import asyncio
import json

from RobotRaconteur.Client import RR, RRN

from . import webui_browser

core = None


def start(config_json):
    global core
    RRN.SetLogLevelFromString("WARNING")
    RR.SetPythonTracebackPrintExc(True)

    core = webui_browser.create(asyncio.get_event_loop(), json.loads(config_json))
    # run() shows its errors with show_error, which tells the extension
    core.create_task(core.run())
    return core


def is_loaded():
    return core is not None and core.loaded
