// Step 1 spike, part A: can one Pyodide runtime in Node drive Vue 2 + BootstrapVue running in a jsdom window, through
// the unchanged pyri.webui_browser.vue wrapper?
//
// Usage (in podman): node spike/vue_jsdom.mjs <webui static dir>
import fs from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";
import { loadPyodide } from "pyodide";

const staticDir = process.argv[2] ?? "/static";
const t0 = Date.now();
const lap = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(2)} s] ${msg}`);

const dom = new JSDOM(`<!DOCTYPE html><html><head></head><body><div id="app"></div></body></html>`,
    { url: "http://localhost:8000/", runScripts: "outside-only", pretendToBeVisual: true });
const win = dom.window;
for (const f of ["deps/vue/dist/vue.js", "deps/bootstrap-vue/dist/bootstrap-vue.js"]) {
    win.eval(fs.readFileSync(path.join(staticDir, f), "utf8"));
}
win.Vue.config.productionTip = false;
win.Vue.config.devtools = false;
win.Vue.use(win.BootstrapVue);
lap(`Vue ${win.Vue.version} + BootstrapVue loaded in jsdom`);

const pyodide = await loadPyodide({ jsglobals: win });
lap(`Pyodide ${pyodide.version} loaded`);

const install = JSON.parse(fs.readFileSync(path.join(staticDir, "webui-install.json"), "utf8"));
const failed = [];
await pyodide.loadPackage(install.wheels.map(w => path.join(staticDir, "wheels", w)),
    { messageCallback: () => {}, errorCallback: (m) => { console.error(m); failed.push(m); } });
if (failed.length) throw new Error(failed.join("\n"));
lap(`${install.wheels.length} wheels loaded`);

await pyodide.runPythonAsync(`
import js
from pyri.webui_browser.vue import Vue, VueComponent, vue_data, vue_method, vue_register_component

@VueComponent
class SpikeCounter(Vue):
    vue_template = """
    <b-card title="Spike">
        <p class="count">Count: {{ count }}</p>
        <b-button ref="inc" variant="primary" @click="increment">Add</b-button>
        <ul><li v-for="n in names" :key="n">{{ n }}</li></ul>
    </b-card>"""
    count = vue_data(0)
    names = vue_data(lambda: ["robot", "tool"])

    @vue_method
    def increment(self, *args):
        self.count += 1
        self.names.push(f"device_{self.count}")

vue_register_component("spike-counter", SpikeCounter)

class SpikeApp(Vue):
    vue_template = '<div id="app"><spike-counter ref="counter"/></div>'

app = SpikeApp(el="#app")
`);
lap("Python Vue app mounted");

const html = () => win.document.getElementById("app").outerHTML;
console.log("--- rendered ---\n" + html());

// A DOM click in jsdom must reach the Python method, and Vue must re-render
win.document.querySelector("button").click();
await new Promise(r => setTimeout(r, 50));
console.log("--- after click ---\n" + html());
const ok = win.document.querySelector(".count").textContent.trim() === "Count: 1";
lap(ok ? "SPIKE A PASSED" : "SPIKE A FAILED");
process.exit(ok ? 0 : 1);
