"""Bridge API: what the native VS Code UI (tree views, pyri:// file system, Run/Stop, Output channel) calls in the
shared runtime. The functions use the running PyriWebUIBrowser's service clients and make the same service calls as
the PyRI components (procedure_list_component, globals_list_component, procedure_util). Each returns JSON (or
None), and the async ones are Promises on the JS side."""

import json
import traceback

import js
from RobotRaconteur.Client import RRN, RR
from pyri.util.robotraconteur import robotraconteur_data_to_plain

from . import bootstrap


def _core():
    if not bootstrap.is_loaded():
        raise Exception("PyRI is not loaded yet")
    return bootstrap.core


async def _client(name, timeout=10.0):
    """The client of a core service. Right after loading, the connection may still be starting: wait for it."""
    sub = _core().device_manager.get_device_subscription(name)
    res, client = sub.TryGetDefaultClient()
    if res:
        return client
    return await sub.AsyncGetDefaultClient(None, timeout)


def _var_consts(var_storage):
    c = RRN.GetConstants("tech.pyri.variable_storage", var_storage)
    return c["VariablePersistence"], c["VariableProtectionLevel"]


def _plain(v):
    try:
        return robotraconteur_data_to_plain(v)
    except Exception:
        return repr(v)


# --- Procedures


async def list_procedures():
    db = await _client("variable_storage")
    ret = []
    for name in await db.async_filter_variables("procedure", "", ["blockly", "pyri"], None):
        tags = list(await db.async_getf_variable_tags("procedure", name, None))
        doc = await db.async_getf_variable_doc("procedure", name, None)
        kind = "blockly" if "blockly" in tags else "pyri" if "pyri" in tags else "unknown"
        ret.append({"name": name, "kind": kind, "doc": doc})
    return json.dumps(sorted(ret, key=lambda p: p["name"]))


async def get_procedure(name):
    v = await (await _client("variable_storage")).async_getf_variable_value("procedure", name, None)
    return json.dumps(v.data)


async def set_procedure(name, src):
    await (await _client("variable_storage")).async_setf_variable_value(
        "procedure", name, RR.VarValue(src, "string"), None
    )


async def new_procedure(name, kind):
    """kind: "pyri" or "blockly". Same variable as procedure_list_component's new_pyri_procedure/new_blockly_procedure"""
    db = await _client("variable_storage")
    persistence, protection = _var_consts(db)
    if kind == "blockly":
        from pyri.webui_browser.components.procedure_util import new_blockly_procedure

        src = json.dumps(new_blockly_procedure(name, ""))
    else:
        src = f"def {name}():\n    pass\n"
    await db.async_add_variable2(
        "procedure",
        name,
        "string",
        RR.VarValue(src, "string"),
        [kind],
        {},
        persistence["const"],
        None,
        protection["read_write"],
        [],
        "User defined procedure",
        False,
        None,
    )


async def copy_procedure(name, copy_name):
    db = await _client("variable_storage")
    persistence, protection = _var_consts(db)
    value = await db.async_getf_variable_value("procedure", name, None)
    tags = await db.async_getf_variable_tags("procedure", name, None)
    doc = await db.async_getf_variable_doc("procedure", name, None)
    await db.async_add_variable2(
        "procedure",
        copy_name,
        "string",
        value,
        tags,
        {},
        persistence["const"],
        None,
        protection["read_write"],
        [],
        doc,
        False,
        None,
    )


async def delete_procedure(name):
    await (await _client("variable_storage")).async_delete_variable("procedure", name, None)


async def run_procedure(name):
    """Run a procedure in the sandbox, as procedure_util.run_procedure does, and return what it printed"""
    try:
        gen = await (await _client("sandbox")).async_execute_procedure(name, [], None)
        res = await gen.AsyncNext(None, None)
        await gen.AsyncClose(None)
        return json.dumps({"ok": True, "printed": list(res.printed)})
    except Exception as e:
        return json.dumps({"ok": False, "error": str(e), "traceback": traceback.format_exc()})


def stop_all():
    from pyri.webui_browser.components.procedure_util import do_stop_all

    core = _core()
    do_stop_all(core, core.device_manager)


async def open_procedure_panel(name):
    """Open a procedure the way the Procedures panel does: PyRI procedures go to a VS Code editor (VS Code host),
    Blockly procedures to the extension's Blockly editor"""
    db = await _client("variable_storage")
    tags = list(await db.async_getf_variable_tags("procedure", name, None))
    core = _core()
    if "blockly" in tags:
        from pyri.webui_browser.components.procedure_blockly_component import open_blockly_editor_panel

        await open_blockly_editor_panel(core, name)
    else:
        from pyri.webui_browser.components.procedure_pyri_component import open_pyri_editor_panel

        await open_pyri_editor_panel(core, name)


async def open_camera_viewer(camera_local_device_name):
    """As the Cameras panel's Open Preview does"""
    from pyri.vision_browser.components.camera_viewer_component import open_camera_viewer_panel

    await open_camera_viewer_panel(_core(), camera_local_device_name)


async def show_panel(panel_id):
    await _core().layout.select_panel(panel_id)


def close_panel(panel_id):
    _core().layout.close_panel(panel_id)


def panel_closeable(panel_id):
    c = _core().layout.panel_configs.get(panel_id)
    return bool(c is not None and c.closeable)


# --- Globals


async def list_globals():
    db = await _client("variable_storage")
    ret = []
    for name in await db.async_filter_variables("globals", "", [], None):
        info = await db.async_getf_variable_info("globals", name, None)
        doc = await db.async_getf_variable_doc("globals", name, None)
        try:
            value = _plain((await db.async_getf_variable_value("globals", name, None)).data)
        except Exception:
            value = None
        ret.append({"name": name, "datatype": info.datatype, "doc": doc, "value": value})
    return json.dumps(sorted(ret, key=lambda g: g["name"]))


async def get_global(name):
    db = await _client("variable_storage")
    info = await db.async_getf_variable_info("globals", name, None)
    value = _plain((await db.async_getf_variable_value("globals", name, None)).data)
    return json.dumps({"name": name, "datatype": info.datatype, "value": value})


_NUMERIC = {
    "double": "float64",
    "single": "float32",
    "int8": "int8",
    "uint8": "uint8",
    "int16": "int16",
    "uint16": "uint16",
    "int32": "int32",
    "uint32": "uint32",
    "int64": "int64",
    "uint64": "uint64",
}


async def set_global(name, value_json):
    """Set a global from JSON. Supports string, the numeric types and their arrays (the types the Globals panel
    creates); other types are read-only here."""
    import numpy as np

    db = await _client("variable_storage")
    datatype = (await db.async_getf_variable_info("globals", name, None)).datatype
    value = json.loads(value_json)
    base = datatype.removesuffix("[]")
    if datatype == "string":
        rr_value = str(value)
    elif base in _NUMERIC:
        rr_value = np.array(value if datatype.endswith("[]") else [value], dtype=_NUMERIC[base])
    else:
        raise Exception(f"Editing globals of type {datatype} isn't supported in VS Code yet")
    await db.async_setf_variable_value("globals", name, RR.VarValue(rr_value, datatype), None)


# --- Devices


def devices():
    """Like the Devices panel: status and state flags from pyri.webui_browser.util"""
    from pyri.webui_browser import util

    core = _core()
    states = core.devices_states
    ret = []
    if states is not None:
        for name, s in states.devices_states.items():
            ret.append(
                {
                    "name": name,
                    "device": str(s.device.name) if s.device is not None else "",
                    "status": util.device_status_name(states, name),
                    "flags": util.device_state_flags(states, name),
                }
            )
    return json.dumps({"connected": states is not None, "devices": sorted(ret, key=lambda d: d["name"])})


# --- Output: forward the Output panel's lines (its sandbox output subscription) to the host


_output_hooked = False


async def hook_output():
    global _output_hooked
    if _output_hooked:
        return
    core = _core()
    panel = await core.layout.get_panel_pyobj_wait("procedure_output")
    terminal = await panel.get_ref_pyobj_wait("output_terminal")
    append_line, append_lines = terminal.append_output_line, terminal.append_output_lines

    def append_output_line(line, text_css_class=None):
        js.window.pyriVSCodeHost.output(json.dumps([[line, text_css_class]]))
        return append_line(line, text_css_class)

    def append_output_lines(lines):
        js.window.pyriVSCodeHost.output(json.dumps([[l, None] if isinstance(l, str) else list(l) for l in lines]))
        return append_lines(lines)

    terminal.append_output_line = append_output_line
    terminal.append_output_lines = append_output_lines
    _output_hooked = True
