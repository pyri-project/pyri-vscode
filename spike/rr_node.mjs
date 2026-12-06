// Step 1 spike, part B: can the Robot Raconteur Pyodide build, in Pyodide in Node (jsglobals = a jsdom window),
// connect to the PyRI services? Uses the WebUI's /config, the same way the browser does.
import fs from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";
import { loadPyodide } from "pyodide";

const staticDir = process.argv[2] ?? "/static";
const t0 = Date.now();
const lap = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(2)} s] ${msg}`);

const config = await (await fetch("http://localhost:8000/config")).json();
lap(`/config: device_manager_url = ${config.device_manager_url}`);

const dom = new JSDOM(`<!DOCTYPE html><html><body></body></html>`,
    { url: "http://localhost:8000/", runScripts: "outside-only", pretendToBeVisual: true });
const pyodide = await loadPyodide({ jsglobals: dom.window });
const install = JSON.parse(fs.readFileSync(path.join(staticDir, "webui-install.json"), "utf8"));
await pyodide.loadPackage(install.wheels.map(w => path.join(staticDir, "wheels", w)), { messageCallback: () => {} });
lap("Pyodide + wheels loaded");

pyodide.globals.set("config_json", JSON.stringify(config));
const result = await pyodide.runPythonAsync(`
import json, asyncio
from RobotRaconteur.Client import *
from pyri.webui_browser import fill_rr_url_template
from pyri.device_manager_client import DeviceManagerClient

config = json.loads(config_json)
url = fill_rr_url_template(config["device_manager_url"])
dm = DeviceManagerClient(url, autoconnect=False, tcp_ipv4_only=True)
await dm.async_refresh_devices(5)
dm.connect_device("variable_storage")
names = sorted(dm.get_device_names())
sub = dm.get_device_subscription("variable_storage")
vs = None
for _ in range(100):
    try:
        vs = sub.GetDefaultClient()
        break
    except Exception:
        await asyncio.sleep(0.1)
src = await vs.async_getf_variable_value("procedure", "hello_vscode", None)
json.dumps({"devices": names, "procedure": src.data})
`);
console.log(result);
const r = JSON.parse(result);
const ok = r.procedure.includes("Hello from PyRI") && r.devices.includes("robot");
lap(ok ? "SPIKE B PASSED" : "SPIKE B FAILED");
process.exit(ok ? 0 : 1);
