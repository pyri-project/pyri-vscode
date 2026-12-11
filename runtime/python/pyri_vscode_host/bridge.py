"""Bridge API: what the native VS Code UI (tree views, pyri:// file system, Run/Stop, Output channel) calls in the
shared runtime. The functions use the running PyriWebUIBrowser's service clients and make the same service calls as
the PyRI components (procedure_list_component, globals_list_component, procedure_util). Each returns JSON (or
None), and the async ones are Promises on the JS side."""

import asyncio
import json
import traceback

import js
from RobotRaconteur.Client import RRN, RR
from pyri.util.robotraconteur import robotraconteur_data_to_plain

from . import bootstrap
from pyri.util.procedures import check_procedure_name, rename_procedure_function
from pyri.util.variable_storage import new_variable_definition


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


def _json_safe(v):
    """v with only what json.dumps takes. robotraconteur_data_to_plain leaves numpy values inside the tuples of
    structured arrays (such as the uuid of an image's data_header source), and numpy scalars"""
    import numpy as np

    if isinstance(v, dict):
        return {str(k): _json_safe(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_json_safe(x) for x in v]
    if isinstance(v, np.ndarray):
        return _json_safe(v.tolist())
    if isinstance(v, np.generic):
        return _json_safe(v.item())
    if isinstance(v, (bytes, bytearray, memoryview)):
        return list(bytes(v))
    if isinstance(v, float) and v != v:
        return None
    if v is None or isinstance(v, (str, int, float, bool)):
        return v
    return repr(v)


def _plain(v):
    try:
        return _json_safe(robotraconteur_data_to_plain(v))
    except Exception:
        return repr(v)


# A global value longer than this (as JSON) is summarized in the Globals tree, not sent whole: an image would send
# its data on every refresh
_TREE_VALUE_MAX = 2000

COMPRESSED_IMAGE = "com.robotraconteur.image.CompressedImage"
_IMAGE_TYPES = (COMPRESSED_IMAGE, "com.robotraconteur.image.Image")


def _value_summary(datatype, value):
    """A short text for a value too large for the Globals tree"""
    import numpy as np

    if datatype in _IMAGE_TYPES and value is not None:
        try:
            info = value.image_info
            data = np.asarray(value.data, dtype=np.uint8)
            fmt = ""
            if datatype == _IMAGE_TYPES[0]:
                head = data[:4].tobytes()
                fmt = " PNG" if head.startswith(b"\x89PNG") else " JPEG" if head.startswith(b"\xff\xd8\xff") else ""
            return f"{int(info.width)} × {int(info.height)}{fmt} image, {data.size / 1024:.0f} KB"
        except Exception:
            pass
    try:
        n = np.asarray(value).size if isinstance(value, np.ndarray) else None
    except Exception:
        n = None
    return f"{n} values" if n is not None else "a large value"


# --- Procedures


async def list_procedures():
    db = await _client("variable_storage")
    ret = []
    for info in await db.async_query_variables_info(
        json.dumps({"device": "procedure", "tags": {"$in": ["procedure:pyri", "procedure:blockly"]}}), None
    ):
        tags = list(info.tags)
        kind = "blockly" if "procedure:blockly" in tags else "pyri" if "procedure:pyri" in tags else "unknown"
        ret.append({"name": info.name, "kind": kind, "doc": info.doc, "tags": tags})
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
    await db.async_add_variable3(
        new_variable_definition(
            RRN,
            db,
            "procedure",
            name,
            "string",
            RR.VarValue(src, "string"),
            [f"procedure:{kind}"],
            persistence=persistence["const"],
            doc="User defined procedure",
        ),
        False,
        None,
    )


async def copy_procedure(name, copy_name):
    """Copy a procedure (value, tags and doc), with its function renamed to copy_name, so the copy runs"""
    check_procedure_name(copy_name)
    db = await _client("variable_storage")
    persistence, protection = _var_consts(db)
    value = await db.async_getf_variable_value("procedure", name, None)
    tags = await db.async_getf_variable_tags("procedure", name, None)
    doc = await db.async_getf_variable_doc("procedure", name, None)
    src = rename_procedure_function(value.data, list(tags or []), name, copy_name)
    await db.async_add_variable3(
        new_variable_definition(
            RRN,
            db,
            "procedure",
            copy_name,
            "string",
            RR.VarValue(src, "string"),
            tags,
            persistence=persistence["const"],
            doc=doc,
        ),
        False,
        None,
    )


async def rename_variable(device, name, new_name):
    """Rename a procedure ("procedure"), user module ("user_module") or global ("globals"). It stays the same variable (rename_variable keeps its
    uid, tags and doc). A procedure's function is renamed too, so it still runs: that is a second change, right after
    the rename"""
    db = await _client("variable_storage")
    if device == "procedure":
        check_procedure_name(new_name)
    elif device == USER_MODULE_DEVICE:
        check_user_module_name(new_name)
    await db.async_rename_variable(device, name, new_name, None)
    if device == "procedure" and new_name != name:
        value = await db.async_getf_variable_value("procedure", new_name, None)
        tags = list(await db.async_getf_variable_tags("procedure", new_name, None) or [])
        src = rename_procedure_function(value.data, tags, name, new_name)
        if src != value.data:
            await db.async_setf_variable_value("procedure", new_name, RR.VarValue(src, "string"), None)


async def delete_procedure(name):
    await (await _client("variable_storage")).async_delete_variable("procedure", name, None)


async def run_procedure(name):
    """Run a procedure in the sandbox, as procedure_util.run_procedure does, and return what it printed"""
    try:
        from pyri.util.procedures import ACTION_STATUS_RUNNING

        gen = await (await _client("sandbox")).async_execute_procedure(name, [], None)
        # The first status (running) only gives the run number: the next one is the result
        res = await gen.AsyncNext(None, None)
        while res.action_status == ACTION_STATUS_RUNNING:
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
    if "procedure:blockly" in tags:
        from pyri.webui_browser.components.procedure_blockly_component import open_blockly_editor_panel

        await open_blockly_editor_panel(core, name)
    else:
        from pyri.webui_browser.components.procedure_pyri_component import open_pyri_editor_panel

        await open_pyri_editor_panel(core, name)


async def open_camera_viewer(camera_nickname):
    """As the Cameras panel's Open Preview does"""
    from pyri.vision_browser.components.camera_viewer_component import open_camera_viewer_panel

    await open_camera_viewer_panel(_core(), camera_nickname)


async def show_panel(panel_id):
    await _core().layout.select_panel(panel_id)


def close_panel(panel_id):
    _core().layout.close_panel(panel_id)


def panel_closeable(panel_id):
    c = _core().layout.panel_configs.get(panel_id)
    return bool(c is not None and c.closeable)


# --- User modules: Python files in the variable storage (device "user_module", tag "user_module:python"), loaded
# by the sandbox. Their @procedure functions run as "module.name".

USER_MODULE_DEVICE = "user_module"
USER_MODULE_TAG = "user_module:python"

NEW_USER_MODULE_SOURCE = """from pyri.user_module import sandbox_function, procedure


@procedure
def hello():
    print("Hello from a user module")
"""


def check_user_module_name(name):
    # Imported here: pyri-common comes from the server's browser wheels, and an older one doesn't have it
    from pyri.user_module import is_valid_module_name

    if not is_valid_module_name(name or ""):
        raise ValueError(
            f'Invalid user module name "{name}": use a lowercase letter, then lowercase letters, digits and _, '
            "not ending with _"
        )


async def list_user_modules():
    db = await _client("variable_storage")
    ret = [
        {"name": info.name, "doc": info.doc, "tags": list(info.tags)}
        for info in await db.async_query_variables_info(
            json.dumps({"device": USER_MODULE_DEVICE, "tags": {"$in": [USER_MODULE_TAG]}}), None
        )
    ]
    return json.dumps(sorted(ret, key=lambda m: m["name"]))


async def new_user_module(name, src=None):
    """A new user module, with a template if src is None"""
    check_user_module_name(name)
    db = await _client("variable_storage")
    persistence, protection = _var_consts(db)
    await db.async_add_variable3(
        new_variable_definition(
            RRN,
            db,
            USER_MODULE_DEVICE,
            name,
            "string",
            RR.VarValue(NEW_USER_MODULE_SOURCE if src is None else src, "string"),
            [USER_MODULE_TAG],
            persistence=persistence["const"],
            doc="User module",
        ),
        False,
        None,
    )


async def set_user_module(name, src):
    await (await _client("variable_storage")).async_setf_variable_value(
        USER_MODULE_DEVICE, name, RR.VarValue(src, "string"), None
    )


async def copy_user_module(name, copy_name):
    value = await (await _client("variable_storage")).async_getf_variable_value(USER_MODULE_DEVICE, name, None)
    await new_user_module(copy_name, value.data)


async def delete_user_module(name):
    await (await _client("variable_storage")).async_delete_variable(USER_MODULE_DEVICE, name, None)


async def _sandbox_list(function, default):
    """A JSON list from the sandbox (getf_procedures, getf_user_module_diagnostics), or default with a sandbox that
    doesn't have it (older than user modules)"""
    sandbox = await _client("sandbox")
    if not hasattr(sandbox, "async_" + function):
        return default
    return await getattr(sandbox, "async_" + function)(None)


async def module_procedures():
    """The user modules' procedures, from the sandbox: [{name ("module.procedure"), kind "module", module,
    parameters, doc}]"""
    procedures = json.loads(await _sandbox_list("getf_procedures", "[]"))
    return json.dumps([p for p in procedures if p.get("kind") == "module"])


async def user_module_diagnostics():
    """The sandbox's messages about user modules that failed to load and name conflicts: a list of strings"""
    return await _sandbox_list("getf_user_module_diagnostics", "[]")


def user_module_api_source():
    """The source of pyri.user_module (pyri-common, from the server's browser wheels), for the Python stubs that
    Pylance uses. None with a pyri-common that doesn't have it."""
    import importlib.util

    spec = importlib.util.find_spec("pyri.user_module")
    if spec is None or not spec.origin:
        return None
    with open(spec.origin) as f:
        return f.read()


# --- Globals


async def list_globals(show_quiet=False):
    """The Globals tree: globals, and bundles (PLAN_0.5.md, section 3) with their members as children. Quiet globals
    and bundles are left out unless show_quiet, as in the WebUI's Globals list"""
    from pyri.webui_browser.variable_rows import BundleEntry, build_entries

    db = await _client("variable_storage")
    infos = list(await db.async_query_variables_info(json.dumps({"device": "globals"}), None))
    bundle_attribute_categories = set()
    try:
        for c in await db.async_getf_tag_categories(None):
            if c.bundle_attribute:
                bundle_attribute_categories.add(c.category)
    except Exception:
        traceback.print_exc()
    values = {}

    async def item(info, member_of=None, key=None):
        if info.name not in values:
            # (value, summary): an image or a large value has a summary instead
            try:
                raw = (await db.async_getf_variable_value("globals", info.name, None)).data
                plain = _plain(raw)
                if info.datatype in _IMAGE_TYPES or len(json.dumps(plain)) > _TREE_VALUE_MAX:
                    values[info.name] = (None, _value_summary(info.datatype, raw))
                else:
                    values[info.name] = (plain, None)
            except Exception:
                values[info.name] = (None, None)
        value, summary = values[info.name]
        return {
            "type": "global",
            "name": info.name,
            "datatype": info.datatype,
            "doc": info.doc,
            "tags": list(info.tags),
            "value": value,
            "summary": summary,
            "member_of": member_of,
            "key": key,
        }

    all_bundles = {t.split(":", 1)[1].split("=", 1)[0] for i in infos for t in i.tags if t.startswith("bundle:")}
    ret = []
    current = None
    for e in build_entries(infos, bool(show_quiet), all_bundles, lambda c: c in bundle_attribute_categories):
        if isinstance(e, BundleEntry):
            current = {
                "type": "bundle",
                "name": e.name,
                "attribute_tags": list(e.attribute_tags),
                "quiet": e.quiet,
                "children": [],
            }
            ret.append(current)
        elif e.member_of is not None:
            current["children"].append(await item(e.info, e.member_of, e.key))
        else:
            ret.append(await item(e.info))
    return json.dumps(ret)


# --- Importing and exporting globals as files (the variable storage's export_variables and import_variables)

TOO_OLD = "The variable storage service is too old to import and export files: update PyRI"
WHEELS_TOO_OLD = (
    "The PyRI WebUI packages the server serves are too old for this extension: run pyri-webui-install (in a "
    "development workspace, pyri-cli dev --dev-install-webui), restart the server, and reload the window"
)


async def _transfer_client():
    db = await _client("variable_storage")
    if not hasattr(db, "async_export_variables"):
        raise Exception(TOO_OLD)
    return db


def _format_json(f):
    return {
        "format": f.format,
        "display_name": f.display_name,
        "extensions": list(f.extensions),
        "mime_type": f.mime_type,
        "can_import": bool(f.can_import),
        "can_export": bool(f.can_export),
        "multiple": bool(f.multiple),
        "needs_datatype": bool(f.needs_datatype),
        "import_datatypes": list(f.import_datatypes),
    }


async def globals_to_export(names_json="[]", bundles_json="[]"):
    """The names and datatypes of the globals to export: the named ones and the members of the named bundles (in
    order, each once), or every global if both are empty"""
    try:
        from pyri.webui_browser.variable_rows import selected_variable_names
    except ImportError:
        raise Exception(WHEELS_TOO_OLD) from None
    from types import SimpleNamespace

    db = await _client("variable_storage")
    infos = list(await db.async_query_variables_info(json.dumps({"device": "globals"}), None))
    names, bundles = json.loads(names_json), json.loads(bundles_json)
    if names or bundles:
        rows = [SimpleNamespace(row_kind="bundle", variable_name=b) for b in bundles]
        rows += [SimpleNamespace(row_kind="variable", variable_name=n) for n in names]
        selected = selected_variable_names(rows, infos)
    else:
        selected = [i.name for i in infos]
    by_name = {i.name: i for i in infos}
    return json.dumps([{"name": n, "datatype": by_name[n].datatype} for n in selected if n in by_name])


async def variable_formats(datatypes_json="[]"):
    """The file formats (VariableFormatInfo as JSON). With datatypes, only those that can export all of them"""
    db = await _transfer_client()
    return json.dumps([_format_json(f) for f in await db.async_getf_variable_formats(json.loads(datatypes_json), None)])


async def export_globals(names_json, format):
    """Export globals (names; [] for all) to a file: {filename, mime_type, data (Uint8Array)}, not JSON"""
    from pyodide.ffi import to_js

    try:
        from pyri.webui_browser.variable_transfer_ui import export_file
    except ImportError:
        raise Exception(WHEELS_TOO_OLD) from None

    db = await _transfer_client()
    data, info = await export_file(db, "globals", json.loads(names_json), format)
    return to_js(
        {"filename": info.filename, "mime_type": info.mime_type, "format": info.format, "data": to_js(data)},
        dict_converter=js.Object.fromEntries,
    )


async def import_globals(
    data, filename, format="", name="", datatype="", overwrite=False, dry_run=True, options_json="{}"
):
    """Import globals from a file's bytes (a Uint8Array). options_json: {split, doc, tags, persistence,
    default_protection} (pyri.util.variable_files.import_options). Returns the VariableImportResult as JSON, with
    summary (the text for the user) and flags (what the service found in the file: map, needs_datatype, metadata)"""
    try:
        from pyri.util.variable_files import import_options, import_summary, result_flags
        from pyri.webui_browser.variable_transfer_ui import import_file
    except ImportError:
        raise Exception(WHEELS_TOO_OLD) from None

    db = await _transfer_client()
    b = data.to_bytes() if hasattr(data, "to_bytes") else bytes(data)
    options = import_options(**json.loads(options_json or "{}"))
    res = await import_file(
        db,
        "globals",
        b,
        str(filename),
        format or "",
        name or "",
        datatype or "",
        (),
        bool(overwrite),
        bool(dry_run),
        options,
    )
    return json.dumps(
        {
            "ok": bool(res.ok),
            "dry_run": bool(res.dry_run),
            "format": res.format,
            "items": [
                {
                    "name": i.name,
                    "action": i.action,
                    "datatype": i.datatype,
                    "message": i.message,
                    "exists": bool(i.exists),
                }
                for i in res.items
            ],
            "flags": result_flags(res),
            "summary": import_summary(res),
        }
    )


async def get_global(name):
    db = await _client("variable_storage")
    info = await db.async_getf_variable_info("globals", name, None)
    value = _plain((await db.async_getf_variable_value("globals", name, None)).data)
    return json.dumps({"name": name, "datatype": info.datatype, "value": value})


async def set_global(name, value_json):
    """Set a global from JSON: a string, a bool, a number, or a list (of lists, for a matrix) of them. Supports the
    simple types (pyri.util.simple_values: string, bool, the numeric types, their arrays and matrices), as the WebUI's
    Globals editors do; other types are read-only here."""
    # Imported here: pyri-common comes from the server's browser wheels, and an older one doesn't have it
    from pyri.util.simple_values import is_simple_datatype, parse_simple_value

    db = await _client("variable_storage")
    datatype = (await db.async_getf_variable_info("globals", name, None)).datatype
    if not is_simple_datatype(datatype):
        raise Exception(f"Editing globals of type {datatype} isn't supported in VS Code yet")
    rr_value = parse_simple_value(datatype, json.loads(value_json))
    await db.async_setf_variable_value("globals", name, RR.VarValue(rr_value, datatype), None)


# --- Image globals (com.robotraconteur.image.CompressedImage), edited in the extension's image editor


def _image_format(data):
    """ "png", "jpg" or None for the bytes of an image file"""
    b = bytes(data[:8])
    if b.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if b.startswith(b"\xff\xd8\xff"):
        return "jpg"
    return None


def _image_size(b):
    """(width, height) of PNG or JPEG bytes, from the file's header. Raises ValueError if neither"""
    fmt = _image_format(b)
    if fmt == "png":
        if len(b) < 24 or b[12:16] != b"IHDR":
            raise ValueError("The PNG image has no header")
        return int.from_bytes(b[16:20], "big"), int.from_bytes(b[20:24], "big")
    if fmt == "jpg":
        i = 2
        while i + 9 < len(b):
            if b[i] != 0xFF:
                i += 1
                continue
            marker = b[i + 1]
            if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7 or marker == 0xFF:
                i += 1 if marker == 0xFF else 2
                continue
            # The start of frame markers (not DHT C4, JPG C8 or DAC CC) give the size
            if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                return int.from_bytes(b[i + 7 : i + 9], "big"), int.from_bytes(b[i + 5 : i + 7], "big")
            i += 2 + int.from_bytes(b[i + 2 : i + 4], "big")
        raise ValueError("The JPEG image has no size")
    raise ValueError("The image is not a PNG or JPEG image")


async def global_image_format(name):
    """JSON: "png" or "jpg" if the global is an image the image editor opens (a CompressedImage of a PNG or JPEG),
    else null"""
    db = await _client("variable_storage")
    info = await db.async_getf_variable_info("globals", name, None)
    if info.datatype != COMPRESSED_IMAGE:
        return json.dumps(None)
    img = (await db.async_getf_variable_value("globals", name, None)).data
    return json.dumps(_image_format(bytes(memoryview(img.data))) if img is not None else None)


async def read_global_image(name):
    """The image file of an image global (its PNG or JPEG bytes, base64) and its updated_on (the file's mtime)"""
    import base64

    v = await (await _client("variable_storage")).async_getf_variable("globals", name, None)
    if v.info.datatype != COMPRESSED_IMAGE:
        raise Exception(f"{name} is not an image (com.robotraconteur.image.CompressedImage)")
    data = bytes(memoryview(v.value.data.data))
    return json.dumps({"b64": base64.b64encode(data).decode("ascii"), "updated_on": _time_ms(v.info.updated_on)})


async def write_global_image(name, b64):
    """Replace an image global's image with a PNG or JPEG file (base64). The image's other fields, such as its
    data_header, are kept"""
    import base64

    import numpy as np

    data = base64.b64decode(b64)
    width, height = _image_size(data)
    db = await _client("variable_storage")
    info = await db.async_getf_variable_info("globals", name, None)
    if info.datatype != COMPRESSED_IMAGE:
        raise Exception(f"{name} is not an image (com.robotraconteur.image.CompressedImage)")
    img = (await db.async_getf_variable_value("globals", name, None)).data
    if img.image_info is None:
        img.image_info = RRN.NewStructure("com.robotraconteur.image.ImageInfo", db)
    img.image_info.width = width
    img.image_info.height = height
    img.image_info.step = 0
    # com.robotraconteur.image.ImageEncoding.compressed
    img.image_info.encoding = 0x6000
    img.data = np.frombuffer(data, dtype=np.uint8)
    await db.async_setf_variable_value("globals", name, RR.VarValue(img, COMPRESSED_IMAGE), None)


# --- Variables as files (the pyri: file system), and their changes


def _time_ms(t):
    """A DateTimeUTC as milliseconds since the epoch, to the microsecond (the precision a double keeps), for a file's
    mtime. The variable storage makes updated_on strictly increase for each variable, so an edit always moves it."""
    if t is None:
        return 0
    t = t[0]
    return round(int(t["seconds"]) * 1000 + int(t["nanoseconds"]) / 1e6, 3)


async def read_variable(device, name):
    """A procedure ("procedure"), user module ("user_module") or global ("globals") with its datatype, tags, updated_on and uid, read in one call so
    that the value and its time match"""
    v = await (await _client("variable_storage")).async_getf_variable(device, name, None)
    value = v.value.data if device in ("procedure", USER_MODULE_DEVICE) else _plain(v.value.data)
    return json.dumps(
        {
            "value": value,
            "datatype": v.info.datatype,
            "tags": list(v.info.tags or []),
            "updated_on": _time_ms(v.info.updated_on),
            "uid": getattr(v.info, "uid", "") or "",
        }
    )


# The changes the extension follows: procedures, user modules and globals
_WATCH_FILTER = json.dumps({"device": {"$in": ["procedure", "user_module", "globals"]}})
_watching = False


def _post_changes(msg):
    js.window.pyriVSCodeHost.variableChanges(json.dumps(msg))


def _forwarded_changes(c, change_types):
    """A variable change as the extension host gets it. A rename (rename_variable) is the old name's file deleted and
    the new name's added, which is how the extension shows it"""
    change = {
        "type": change_types.get(c.change_type, "reset"),
        "device": c.device,
        "name": c.name,
        "tags": list(c.tags or []),
        "updated_on": _time_ms(c.updated_on),
        "configuration": getattr(c, "configuration", "") or "",
    }
    if change["type"] != "renamed":
        return [change]
    return [dict(change, type="deleted", name=getattr(c, "old_name", "") or ""), dict(change, type="added")]


async def watch_variable_changes():
    """Forward the variable storage's changes to procedures, user modules and globals to the extension host
    (pyriVSCodeHost.variableChanges). Each message is {"reset": bool, "changes": [...]}: reset means reload
    everything (the follow started or restarted, the follow fell behind, or a device was reset). A variable storage
    without change notifications gets {"supported": false}, once, and the extension keeps polling."""
    global _watching
    if _watching:
        return
    _watching = True
    change_types = None
    while True:
        try:
            db = await _client("variable_storage")
        except Exception:
            await asyncio.sleep(1)
            continue
        if not hasattr(db, "async_getf_variable_changes"):
            _post_changes({"supported": False})
            return
        if change_types is None:
            change_types = {
                v: k for k, v in RRN.GetConstants("tech.pyri.variable_storage", db)["VariableChangeType"].items()
            }
        gen = None
        try:
            gen = await db.async_getf_variable_changes(_WATCH_FILTER, None)
            # Reload now that the generator has started, so no change between the two is missed
            _post_changes({"reset": True, "changes": []})
            while True:
                res = await gen.AsyncNext(None, None)
                changes = [x for c in res.changes for x in _forwarded_changes(c, change_types)]
                reset = not res.complete or any(c["type"] == "reset" for c in changes)
                if reset or changes:
                    _post_changes({"reset": reset, "changes": changes})
        except RR.StopIterationException:
            pass
        except Exception:
            traceback.print_exc()
            await asyncio.sleep(2)
        finally:
            if gen is not None:
                try:
                    await gen.AsyncClose(None)
                except Exception:
                    pass


_watching_execution = False


def watch_execution_state():
    """Forward the sandbox's execution state (core.execution_monitor: the running procedure's lines and blocks) to the
    extension host (pyriVSCodeHost.executionState), on each change. Returns False if the WebUI has no execution
    monitor (an older pyri-webui-browser)"""
    global _watching_execution
    monitor = getattr(_core(), "execution_monitor", None)
    if monitor is None:
        return False
    if not _watching_execution:
        _watching_execution = True
        monitor.add_listener(lambda state: js.window.pyriVSCodeHost.executionState(json.dumps(state)))
    return True


# --- Debugging: the sandbox's debug object (tech.pyri.sandbox.PyriSandboxDebug), for extension/debug_adapter.cjs

_STEP_KINDS = {"over": 0, "into": 1, "out": 2}  # tech.pyri.sandbox.DebugStepKind


async def _debug():
    """The sandbox's debug object. Fails if the sandbox has none (Python 3.11, an older sandbox, or debugging
    disabled)"""
    sandbox = await _client("sandbox")
    if not hasattr(sandbox, "async_get_debug"):
        raise Exception("This sandbox has no debugger: update pyri-sandbox")
    return await sandbox.async_get_debug(None)


def debug_execution_state():
    """The execution state the WebUI's monitor last received (a dict as JSON), or null"""
    monitor = getattr(_core(), "execution_monitor", None)
    return json.dumps(monitor.state if monitor is not None else None)


async def debug_set_breakpoints(client_id, source_type, source_name, lines_json="[]", block_ids_json="[]"):
    """Set one client's breakpoints in one procedure or user module. Returns the verified lines (JSON)"""
    import numpy as np

    lines = np.array(json.loads(lines_json), dtype=np.int32)
    verified = await (await _debug()).async_setf_breakpoints(
        client_id, source_type, source_name, lines, json.loads(block_ids_json), None
    )
    return json.dumps([int(x) for x in verified])


async def debug_set_exception_filters(client_id, filters_json="[]"):
    await (await _debug()).async_setf_exception_breakpoints(client_id, json.loads(filters_json), None)
    return "null"


async def debug_clear_breakpoints(client_id):
    await (await _debug()).async_clear_breakpoints(client_id, None)
    return "null"


async def debug_keepalive(client_id):
    await (await _debug()).async_keepalive(client_id, None)
    return "null"


async def debug_pause():
    await (await _debug()).async_pause(None)
    return "null"


async def debug_resume():
    await (await _debug()).async_resume(None)
    return "null"


async def debug_step(kind):
    await (await _debug()).async_step(_STEP_KINDS[kind], None)
    return "null"


async def debug_frame_variables(pause_id, frame_index, path):
    """The variables of a paused frame at path (sandbox debug.getf_frame_variables), as JSON"""
    ret = await (await _debug()).async_getf_frame_variables(int(pause_id), int(frame_index), str(path), None)
    return json.dumps(
        [
            {
                "name": str(v.name),
                "display_name": str(v.display_name),
                "type_name": str(v.type_name),
                "value": str(v.value),
                "expandable": bool(v.expandable),
                "path": str(v.path),
            }
            for v in ret
        ]
    )


# --- Configurations (PLAN_0.5.md, section 4)


async def configurations():
    """{"current": name, "configurations": [{name, doc, is_current}]}"""
    db = await _client("variable_storage")
    configs = [
        {"name": c.name, "doc": c.doc, "is_current": bool(c.is_current)}
        for c in await db.async_getf_configurations(None)
    ]
    return json.dumps({"current": next((c["name"] for c in configs if c["is_current"]), ""), "configurations": configs})


async def set_current_configuration(name):
    """Change the current configuration. The variable storage refuses while a program runs"""
    await (await _client("variable_storage")).async_setf_current_configuration(name, None)


# --- Devices


# The device manager variables' tags (nickname -> tags) and when they were read: devices() reads them every few seconds
_device_tags = {}
_device_tags_time = 0.0
_DEVICE_TAGS_PERIOD = 3.0


async def _read_device_tags():
    global _device_tags, _device_tags_time
    import time

    now = time.monotonic()
    if now - _device_tags_time < _DEVICE_TAGS_PERIOD:
        return _device_tags
    _device_tags_time = now
    try:
        db = await _client("variable_storage")
        infos = await db.async_query_variables_info(json.dumps({"device": "device_manager"}), None)
        _device_tags = {i.name: list(i.tags or []) for i in infos}
    except Exception:
        pass
    return _device_tags


async def devices(show_quiet=False):
    """Like the Devices panel: status and state flags from pyri.webui_browser.util. A quiet device (display:quiet,
    such as PyRI's own services) is left out while it is ready, unless show_quiet"""
    from pyri.webui_browser import util
    from pyri.util.device_tags import device_visible

    core = _core()
    states = core.devices_states
    tags = await _read_device_tags()
    ret = []
    if states is not None:
        for name, s in states.devices_states.items():
            status = util.device_status_name(states, name)
            if not device_visible(tags.get(name), status, show_quiet):
                continue
            ret.append(
                {
                    "name": name,
                    "device": str(s.device.name) if s.device is not None else "",
                    "status": status,
                    "flags": util.device_state_flags(states, name),
                    "tags": tags.get(name, []),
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
