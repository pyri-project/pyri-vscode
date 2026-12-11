// The shared PyRI runtime: one Pyodide + jsdom window running the PyRI WebUI (pyri.webui_browser and its
// plugins) with the VS Code host in python/pyri_vscode_host. Runs in the VS Code extension host (or plain Node for tests).
//
// It does the job of pyri-webui-server's index.html + webui_bootstrap.js: get /config and the wheels from the PyRI
// WebUI server, then start PyriWebUIBrowser.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { JSDOM, VirtualConsole } from "jsdom";
import { loadPyodide } from "pyodide";
import { MjpegServer } from "./mjpeg_server.mjs";
import { installImageView, CAMERA_VIEW_MODES } from "./image_view.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

const PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>PyRI</title></head><body>
<div id="loading_screen"></div>
<div id="pyri-webui-browser-app" class="h-100 w-100 position-relative overflow-hidden"></div>
</body></html>`;

/**
 * Events: "stylesheet" (url), "panelAdded" (info), "panelSelected" (panel_id), "loaded",
 * "loadError" ({title, details, message}), "console" (level, text), "output" ([[line, cssClass]...]),
 * "openProcedure" (name, kind), "openImageEditor" (name), "variableChanges" ({reset, changes} or {supported: false}: bridge.watch_variable_changes).
 */
export class PyriRuntime extends EventEmitter {
    /**
     * options.cameraView: "mjpeg" (default) or "pixijs", how camera frames reach the webviews (runtime/image_view.mjs)
     */
    constructor(serverUrl, options = {}) {
        super();
        this.serverUrl = new URL(serverUrl).href;
        this.cameraView = options.cameraView ?? "mjpeg";
        if (!CAMERA_VIEW_MODES.includes(this.cameraView)) throw new Error(`Unknown camera view ${this.cameraView}`);
        // pixijs mode: function(islandId, placeholderElement, frameBytes) -> Promise resolved when the frame is shown,
        // or null if no view shows it (set by the host)
        this.islandFrameHandler = null;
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
        // The callbacks of the Python side (python/pyri_vscode_host)
        win.pyriVSCodeHost = {
            addStylesheet: (url) => { this.stylesheets.push(url); this.emit("stylesheet", url); },
            panelAdded: (json) => { const info = JSON.parse(json); this.panels.set(info.panel_id, info);
                                    this.emit("panelAdded", info); },
            panelSelected: (panelId) => this.emit("panelSelected", panelId),
            output: (json) => this.emit("output", JSON.parse(json)),
            variableChanges: (json) => this.emit("variableChanges", JSON.parse(json)),
            executionState: (json) => this.emit("executionState", JSON.parse(json)),
            openProcedure: (name, kind) => this.emit("openProcedure", name, kind ?? "pyri"),
            openImageEditor: (name) => this.emit("openImageEditor", String(name)),
            // VSCodeWebUIBrowser.save_file and open_file: the host's file dialogs (fileDialogs, set by the
            // extension). saveFile resolves to true if saved; openFile to {name, data: Uint8Array} or null
            saveFile: (filename, data, mimeType) => this.fileDialogs
                ? this.fileDialogs.save(String(filename), new Uint8Array(data), String(mimeType ?? ""))
                : Promise.resolve(false),
            openFile: (accept) => this.fileDialogs ? this.fileDialogs.open(String(accept ?? "")) : Promise.resolve(null),
            // VSCodeWebUIBrowser.hide_loading_screen and show_error
            loaded: () => { this.loaded = true; this.emit("loaded"); },
            showError: (title, details, message) => this.emit("loadError", {
                title, details: String(details ?? ""), message: message ?? null }),
        };
        if (this.cameraView === "mjpeg") this.mjpeg = await new MjpegServer().start();
        installImageView(this, this.cameraView);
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
        this.bootstrap = py.pyimport("pyri_vscode_host.bootstrap");
        this.bootstrap.start(JSON.stringify(this.config));
        lap("PyriWebUIBrowser started");
    }

    /** pixijs camera view mode: the scripts the webviews run (PixiJS, and the vision plugin's pyri_image_view.js
     * read from its wheel), or null if the vision plugin isn't installed */
    async imageViewScripts() {
        if (!this._imageViewScripts) {
            this._imageViewScripts = (async () => {
                const view = this.pyodide.runPython(`
import importlib.resources, importlib.util
(importlib.resources.files("pyri.vision_browser.components").joinpath("pyri_image_view.js").read_text(encoding="utf-8")
 if importlib.util.find_spec("pyri.vision_browser") else None)`);
                if (!view) return null;
                const res = await fetch(new URL("deps/pixi.js/dist/pixi.min.js", this.serverUrl));
                if (!res.ok) throw new Error(`Could not get PixiJS: HTTP ${res.status}`);
                return { pixi: await res.text(), imageView: view };
            })();
        }
        return this._imageViewScripts;
    }

    close() {
        this.mjpeg?.close();
    }

    /** Resolves when PyriWebUIBrowser.run() has finished loading (VSCodeWebUIBrowser.hide_loading_screen) */
    waitLoaded(timeoutMs = 120000) {
        if (this.loaded) return Promise.resolve();
        return new Promise((resolve, reject) => {
            const done = (error) => {
                clearTimeout(timer);
                this.off("loaded", onLoaded);
                this.off("loadError", onError);
                if (error) reject(error); else resolve();
            };
            const onLoaded = () => done();
            const onError = (e) => done(new Error(`${e.title}\n${e.details}`));
            const timer = setTimeout(() => done(new Error("Timed out waiting for the PyRI WebUI to load")), timeoutMs);
            this.on("loaded", onLoaded);
            this.on("loadError", onError);
        });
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
