"""Start the PyRI WebUI with the VS Code host. Used from runtime/pyri_runtime.mjs."""

import asyncio
import json

from RobotRaconteur.Client import RR, RRN

from .host import create_host

core = None


def start(config_json):
    global core
    RRN.SetLogLevelFromString("WARNING")
    RR.SetPythonTracebackPrintExc(True)

    from pyri.webui_browser import PyriWebUIBrowser

    core = PyriWebUIBrowser(asyncio.get_event_loop(), json.loads(config_json), host=create_host())
    # run() shows its own errors with pyriShowLoadError (provided by the extension)
    core.create_task(core.run())
    return core


def is_loaded():
    return core is not None and core._loaded
