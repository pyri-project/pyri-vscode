// Step 2 check: start the full PyriWebUIBrowser headless in Node against the stack, and list what it did.
import { PyriRuntime } from "../runtime/pyri_runtime.mjs";

const rt = new PyriRuntime(process.argv[2] ?? "http://localhost:8000/");
rt.on("console", (level, text) => { if (level !== "info" || text.startsWith("[runtime")) console.log(`${level}: ${text}`); });
rt.on("panelAdded", (p) => console.log(`panel added: ${p.panel_id} (${p.component_type}) "${p.panel_title}"`));
rt.on("panelSelected", (id) => console.log(`panel selected: ${id}`));
await rt.start();
await rt.waitLoaded();
// Let the update loop fetch the devices states and the panels refresh
await new Promise(r => setTimeout(r, 4000));
const core = rt.bootstrap.core;
console.log(`active devices: ${core.active_device_names.toJs().join(", ")}`);
console.log(`stylesheets: ${rt.stylesheets.length}`);
for (const id of rt.panels.keys()) {
    const el = rt.panelRoot(id);
    console.log(`--- ${id}: ${el.outerHTML.length} chars of HTML; text: ${el.textContent.replace(/\s+/g, " ").trim().slice(0, 200)}`);
}
const devText = rt.panelRoot("devices")?.textContent ?? "";
const ok = rt.panels.size > 0 && devText.includes("robot");
console.log(ok ? "HEADLESS CORE PASSED" : "HEADLESS CORE FAILED");
process.exit(ok ? 0 : 1);
