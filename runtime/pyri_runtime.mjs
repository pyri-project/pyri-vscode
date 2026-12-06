// The shared PyRI runtime: one Pyodide + jsdom window running the unchanged PyRI WebUI (pyri.webui_browser and its
// plugins) with the shims in python/pyri_vscode_shims. Runs in the VS Code extension host (or plain Node for tests).
//
// It does the job of pyri-webui-server's index.html + webui_bootstrap.js: get /config and the wheels from the PyRI
// WebUI server, then start PyriWebUIBrowser.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { JSDOM, VirtualConsole } from "jsdom";
import { loadPyodide } from "pyodide";

const here = path.dirname(fileURLToPath(import.meta.url));

const PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>PyRI</title></head><body>
<div id="loading_screen"></div>
<div id="pyri-webui-browser-app" class="h-100 w-100 position-relative overflow-hidden"></div>
</body></html>`;

/**
 * Events: "stylesheet" (url), "panelAdded" (info), "panelSelected" (panel_id), "loadError" ({title, details}),
 * "console" (level, text), "output" ([[line, cssClass]...]), "openProcedure" (name, kind).
 */
export class PyriRuntime extends EventEmitter {
    constructor(serverUrl) {
        super();
        this.serverUrl = new URL(serverUrl).href;
        this.stylesheets = [];
        this.panels = new Map();
        this.window = null;
        this.pyodide = null;
        this.config = null;
    }

    _log(text) { this.emit("console", "info", text); }

    async start() {
        const t0 = Date.now();
        const lap = (m) => this._log(`[runtime ${((Date.now() - t0) / 1000).toFixed(1)} s] ${m}`);

        const res = await fetch(new URL("config", this.serverUrl));
        if (!res.ok) throw new Error(`Could not get ${this.serverUrl}config: HTTP ${res.status}`);
        this.config = await res.json();

        const virtualConsole = new VirtualConsole();
        for (const level of ["log", "info", "warn", "error"]) {
            virtualConsole.on(level, (...args) => this.emit("console", level, args.map(String).join(" ")));
        }
        virtualConsole.on("jsdomError", (e) => this.emit("console", "error", `jsdom: ${e.message}`));
        const dom = new JSDOM(PAGE, { url: this.serverUrl, runScripts: "outside-only", pretendToBeVisual: true,
                                      virtualConsole });
        const win = this.window = dom.window;
        this._installViewport(win);
        // jsdom has no fetch: use Node's, with URLs relative to the page
        win.fetch = (input, init) => fetch(typeof input === "string" ? new URL(input, this.serverUrl) : input, init);
        win.pyriShowLoadError = (title, details) => this.emit("loadError", { title, details: String(details ?? "") });
        win.pyriVSCodeHost = {
            addStylesheet: (url) => { this.stylesheets.push(url); this.emit("stylesheet", url); },
            panelAdded: (json) => { const info = JSON.parse(json); this.panels.set(info.panel_id, info);
                                    this.emit("panelAdded", info); },
            panelSelected: (panelId) => this.emit("panelSelected", panelId),
            output: (json) => this.emit("output", JSON.parse(json)),
            openProcedure: (name, kind) => this.emit("openProcedure", name, kind ?? "pyri"),
        };
        // index.html loads jQuery before anything else
        win.eval(await (await win.fetch("/deps/jquery/dist/jquery.min.js")).text());
        lap("jsdom page ready");

        const py = this.pyodide = await loadPyodide({
            jsglobals: win,
            stdout: (t) => this.emit("console", "info", t),
            stderr: (t) => this.emit("console", "error", t),
        });
        lap(`Pyodide ${py.version} loaded`);

        const failed = [];
        await py.loadPackage(this.config.wheels.map(w => new URL("wheels/" + encodeURIComponent(w), this.serverUrl).href),
            { checkIntegrity: true, messageCallback: () => {}, errorCallback: (m) => failed.push(m) });
        if (failed.length) throw new Error("Loading the Python packages failed:\n" + failed.join("\n"));
        lap(`${this.config.wheels.length} wheels loaded`);

        py.FS.mkdirTree("/pyri_vscode");
        py.mountNodeFS("/pyri_vscode", path.join(here, "python"));
        py.runPython("import sys; sys.path.insert(0, '/pyri_vscode')");
        this.bootstrap = py.pyimport("pyri_vscode_shims.bootstrap");
        this.bootstrap.start(JSON.stringify(this.config));
        lap("PyriWebUIBrowser started");
    }

    /** Resolves when PyriWebUIBrowser.run() has finished loading (it hides the loading screen) */
    async waitLoaded(timeoutMs = 120000) {
        const t_end = Date.now() + timeoutMs;
        let error = null;
        const onError = (e) => { error = e; };
        this.on("loadError", onError);
        try {
            while (!this.bootstrap.is_loaded()) {
                if (error) throw new Error(`${error.title}\n${error.details}`);
                if (Date.now() > t_end) throw new Error("Timed out waiting for the PyRI WebUI to load");
                await new Promise(r => setTimeout(r, 100));
            }
        } finally {
            this.off("loadError", onError);
        }
    }

    // jsdom does no layout: every size is 0. Components that measure (bootstrap-table picks its mobile card view
    // when the page is narrow) get the size of the views showing the panels, set with setViewportSize.
    _installViewport(win) {
        this.viewport = { width: 1280, height: 800 };
        const vp = this.viewport;
        const size = (prop) => ({ configurable: true, get: () => vp[prop] });
        for (const el of [win.document.documentElement, win.document.body]) {
            Object.defineProperty(el, "clientWidth", size("width"));
            Object.defineProperty(el, "clientHeight", size("height"));
        }
        Object.defineProperty(win, "innerWidth", size("width"));
        Object.defineProperty(win, "innerHeight", size("height"));
        Object.defineProperty(win, "outerWidth", size("width"));
        Object.defineProperty(win, "outerHeight", size("height"));
    }

    setViewportSize(width, height) {
        if (width === this.viewport.width && height === this.viewport.height) return;
        this.viewport.width = width;
        this.viewport.height = height;
        this.window.dispatchEvent(new this.window.Event("resize"));
    }

    /** Body-level nodes that are the app itself, not overlays (dialogs, modals, toasts). Vue replaces the mount
     * element #pyri-webui-browser-app with the core app's root, so look for the layout inside. */
    isAppNode(node) {
        if (node.nodeType !== 1) return false;
        return node.id === "loading_screen" || node.id === "pyri-webui-browser-app" ||
            node.classList.contains("pyri-vscode-layout") || !!node.querySelector(".pyri-vscode-layout");
    }

    panelRoot(panelId) {
        for (const el of this.window.document.querySelectorAll("[data-pyri-panel-id]")) {
            if (el.dataset.pyriPanelId === panelId) return el;
        }
        return null;
    }
}
