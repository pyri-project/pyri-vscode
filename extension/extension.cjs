// PyRI for VS Code. One shared runtime (runtime/pyri_runtime.mjs: Pyodide + jsdom running the
// PyRI WebUI) in the extension host, shown through:
// - native views: Procedures, Globals, Devices and Panels trees, status bar, "PyRI" Output channel;
// - normal editors: pyri:/procedures/<name>.py and pyri:/globals/<name>.json (FileSystemProvider);
// - webview tabs that mirror the other PyRI panels (Jog, Program, Welcome, Cameras, Blockly...) with the DOM mirror.
const vscode = require("vscode");
const path = require("node:path");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");

const repo = path.dirname(__dirname);
const { BlocklyEditorProvider, VIEW_TYPE: BLOCKLY_VIEW_TYPE } = require("./blockly_editor.cjs");
const runtimeUrl = (f) => pathToFileURL(path.join(repo, "runtime", f)).href;

// PyRI panels that have a native VS Code replacement: not opened as tabs unless asked for (Show Panel)
const NATIVE_PANELS = new Set(["devices", "procedure_list", "globals_list", "procedure_output"]);

class PyriExtension {
    constructor(context) {
        this.context = context;
        this.output = vscode.window.createOutputChannel("PyRI");
        this.log = vscode.window.createOutputChannel("PyRI Runtime", { log: true });
        this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
        this.stopStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
        // The current configuration (such as real or sim): click to change it
        this.configStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 98);
        this.panels = new Map(); // panel_id -> PanelView
        // The tab that shows the overlays (dialogs and modals PyRI adds to <body>): the tab last interacted with
        this.overlayOwner = null;
        this.loaded = false;
        this.showQuiet = false;
        // True when the variable storage sends change notifications: the procedures and globals trees then
        // refresh on changes instead of polling
        this.changeNotifications = false;
        context.subscriptions.push(this.output, this.log, this.status, this.stopStatus, this.configStatus);
        this.ready = this._start();
    }

    _setStatus(text, tooltip, error = false) {
        this.status.text = text;
        this.status.tooltip = tooltip;
        this.status.command = "pyri.showRuntimeLog";
        this.status.backgroundColor = error ? new vscode.ThemeColor("statusBarItem.errorBackground") : undefined;
        this.status.show();
    }

    async _start() {
        const serverUrl = vscode.workspace.getConfiguration("pyri").get("serverUrl");
        this._setStatus("$(sync~spin) PyRI", `Starting the PyRI runtime (${serverUrl})`);
        try {
            const { PyriRuntime } = await import(runtimeUrl("pyri_runtime.mjs"));
            const { DomMirror } = await import(runtimeUrl("dom_mirror.mjs"));
            const { inlineStylesheets } = await import(runtimeUrl("stylesheets.mjs"));
            this.DomMirror = DomMirror;
            this.inlineStylesheets = inlineStylesheets;
            const cameraView = vscode.workspace.getConfiguration("pyri").get("cameraView");
            const rt = this.rt = new PyriRuntime(serverUrl, { cameraView });
            // pixijs camera view: send each frame to the tab showing its panel, if that tab is live
            rt.islandFrameHandler = (id, el, bytes) => {
                const panelId = el.closest("[data-pyri-panel-id]")?.getAttribute("data-pyri-panel-id");
                const view = panelId && this.panels.get(panelId);
                return view?.panelMirror ? view.sendIslandFrame(id, bytes) : null;
            };
            rt.on("console", (level, text) => {
                if (level === "error") this.log.error(text);
                else if (level === "warn") this.log.warn(text);
                else this.log.info(text);
            });
            rt.on("loadError", (e) => {
                this.log.error(`${e.title}\n${e.message ? e.message + "\n" : ""}${e.details}`);
                this._setStatus("$(error) PyRI", e.title, true);
                vscode.window.showErrorMessage(`PyRI: ${e.title}`, "Show Log").then(a => a && this.log.show());
            });
            rt.on("output", (lines) => { for (const [line] of lines) this.output.appendLine(line); });
            rt.on("openProcedure", (name, kind) => this.openProcedureEditor(name, kind));
            rt.on("panelAdded", (info) => {
                this.panelsTree?.refresh();
                // Golden Layout shows a panel added after loading (an editor the user opened): open its tab
                if (this.loaded && !NATIVE_PANELS.has(info.panel_id)) this.showPanel(info.panel_id);
            });
            rt.on("panelSelected", (id) => { if (this.loaded || !NATIVE_PANELS.has(id)) this.showPanel(id); });
            await rt.start();
            await rt.waitLoaded();
            this.bridge = rt.pyodide.pyimport("pyri_vscode_host.bridge");
            await this.bridge.hook_output();
            // Follow changes to procedures and globals made anywhere (the WebUI, scripts, procedures, Claude Code)
            rt.on("variableChanges", (msg) => this.onVariableChanges(msg));
            Promise.resolve(this.bridge.watch_variable_changes())
                .catch(e => this.log.warn(`Following variable changes stopped: ${e.message}`));
            this.css = await inlineStylesheets(rt.stylesheets);
            this.loaded = true;
            this._setStatus("$(plug) PyRI", `Connected to ${serverUrl}`);
            this.stopStatus.text = "$(debug-stop) Stop All";
            this.stopStatus.tooltip = "Stop all PyRI procedures and the program";
            this.stopStatus.command = "pyri.stopAll";
            this.stopStatus.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
            this.stopStatus.show();
            this.configStatus.command = "pyri.selectConfiguration";
            this.updateConfigurationStatus();
            this.loadSandboxFunctions().catch(e => this.log.warn(`Sandbox functions: ${e.message}`));
            return this;
        } catch (e) {
            this.log.error(e.stack ?? String(e));
            this._setStatus("$(error) PyRI", `The PyRI runtime failed: ${e.message}`, true);
            throw e;
        }
    }

    async call(fn, ...args) {
        await this.ready;
        const r = await this.bridge[fn](...args);
        return typeof r === "string" ? JSON.parse(r) : r;
    }

    /** A message from bridge.watch_variable_changes: update the trees and the open pyri: editors */
    onVariableChanges(msg) {
        if (msg.supported === false) {
            this.log.info("The variable storage has no change notifications: polling for changes");
            return;
        }
        this.changeNotifications = true;
        if (msg.reset) {
            this.fs.fireChangedAllOpen();
        }
        if (msg.reset || msg.changes.some(c => c.type === "configuration")) this.updateConfigurationStatus();
        const events = [];
        for (const c of msg.changes) {
            if (c.type === "configuration") continue;
            const uri = c.device === "procedure"
                ? procedureUri(c.name, c.tags.includes("procedure:blockly") ? "blockly" : "pyri") : globalUri(c.name);
            const type = c.type === "added" ? vscode.FileChangeType.Created
                : c.type === "deleted" ? vscode.FileChangeType.Deleted : vscode.FileChangeType.Changed;
            events.push({ type, uri });
        }
        if (events.length) this.fs.emitter.fire(events);
        if (msg.reset || msg.changes.some(c => c.device === "procedure")) this.proceduresTree?.refresh(true);
        if (msg.reset || msg.changes.some(c => c.device === "globals")) this.globalsTree?.refresh(true);
    }

    async updateConfigurationStatus() {
        try {
            const { current, configurations } = await this.call("configurations");
            this.configuration = current;
            this.configStatus.text = `$(settings) ${current}`;
            this.configStatus.tooltip = `PyRI configuration: ${current}` +
                (configurations.length > 1 ? ` (of ${configurations.map(c => c.name).join(", ")})` : "") +
                "\nPer-configuration variables, such as devices, have a value for each configuration. Click to change.";
            this.configStatus.show();
        } catch (e) {
            this.log.warn(`Reading the configurations failed: ${e.message}`);
        }
    }

    // --- Panels (webview tabs mirroring the PyRI panels)

    async showPanel(panelId) {
        await this.ready;
        const info = this.rt.panels.get(panelId);
        if (!info) throw new Error(`No PyRI panel ${panelId}`);
        let view = this.panels.get(panelId);
        if (view) { view.panel.reveal(); return view; }
        view = new PanelView(this, info);
        this.panels.set(panelId, view);
        return view;
    }

    // --- Procedures in editors

    /** kind "pyri": a text editor; kind "blockly": the PyRI Blockly editor (extension/blockly_editor.cjs) */
    async openProcedureEditor(name, kind = "pyri") {
        if (kind === "blockly") {
            await vscode.commands.executeCommand("vscode.openWith", procedureUri(name, "blockly"), BLOCKLY_VIEW_TYPE,
                                                 { preview: false });
            return;
        }
        const doc = await vscode.workspace.openTextDocument(procedureUri(name));
        await vscode.window.showTextDocument(doc, { preview: false });
    }

    async runProcedure(name) {
        this.output.show(true);
        this.output.appendLine(`--- Run ${name}`);
        const res = await this.call("run_procedure", name);
        if (res.ok) {
            vscode.window.showInformationMessage(`PyRI: procedure ${name} complete` +
                (res.printed.length ? `: ${res.printed.slice(0, 3).join(" | ")}` : ""));
        } else {
            this.output.appendLine(res.traceback);
            vscode.window.showErrorMessage(`PyRI: procedure ${name} failed: ${res.error}`);
        }
        return res;
    }

    // --- Sandbox functions: completion, hover and signature help in pyri: Python documents

    async loadSandboxFunctions() {
        const res = await fetch(new URL("sandbox_functions/all_functions.json", this.rt.serverUrl));
        const funcs = (await res.json()).all_functions;
        this.sandboxFunctions = new Map(funcs.map(f => [f.name, f]));
        const selector = { scheme: "pyri", language: "python" };
        const md = (f) => new vscode.MarkdownString().appendCodeblock(f.full_signature, "python").appendMarkdown("\n\n" + f.docstring);
        this.context.subscriptions.push(
            vscode.languages.registerCompletionItemProvider(selector, {
                provideCompletionItems: () => funcs.map(f => {
                    const item = new vscode.CompletionItem(f.name, vscode.CompletionItemKind.Function);
                    item.detail = f.full_signature;
                    item.documentation = md(f);
                    item.insertText = new vscode.SnippetString(`${f.name}($0)`);
                    item.command = { command: "editor.action.triggerParameterHints", title: "" };
                    return item;
                }),
            }),
            vscode.languages.registerHoverProvider(selector, {
                provideHover: (doc, pos) => {
                    const range = doc.getWordRangeAtPosition(pos);
                    const f = range && this.sandboxFunctions.get(doc.getText(range));
                    return f ? new vscode.Hover(md(f), range) : undefined;
                },
            }),
            vscode.languages.registerSignatureHelpProvider(selector, {
                provideSignatureHelp: (doc, pos) => {
                    const before = doc.lineAt(pos.line).text.slice(0, pos.character);
                    // The innermost call that is still open
                    let depth = 0, commas = 0;
                    for (let i = before.length - 1; i >= 0; i--) {
                        const c = before[i];
                        if (c === ")") depth++;
                        else if (c === "(" && depth > 0) depth--;
                        else if (c === "," && depth === 0) commas++;
                        else if (c === "(" && depth === 0) {
                            const m = before.slice(0, i).match(/([A-Za-z_][A-Za-z0-9_]*)\s*$/);
                            const f = m && this.sandboxFunctions.get(m[1]);
                            if (!f) return undefined;
                            const sig = new vscode.SignatureInformation(f.full_signature, md(f));
                            const params = f.full_signature.slice(f.full_signature.indexOf("(") + 1, -1)
                                .split(",").map(s => s.trim()).filter(Boolean);
                            sig.parameters = params.map(p => new vscode.ParameterInformation(p));
                            const help = new vscode.SignatureHelp();
                            help.signatures = [sig];
                            help.activeSignature = 0;
                            help.activeParameter = Math.min(commas, Math.max(params.length - 1, 0));
                            return help;
                        }
                    }
                    return undefined;
                },
            }, "(", ","));
    }
}

// --- One webview tab mirroring one PyRI panel

// Events that don't move the overlays to the tab they come from
const PASSIVE_EVENTS = new Set(["focusout", "pointerleave", "pointercancel"]);

class PanelView {
    constructor(ext, info) {
        this.ext = ext;
        this.info = info;
        const media = vscode.Uri.file(path.join(repo, "media"));
        this.panel = vscode.window.createWebviewPanel("pyri.panel", info.panel_title, vscode.ViewColumn.Active,
            { enableScripts: true, localResourceRoots: [media] });
        this.panel.iconPath = vscode.Uri.file(path.join(repo, "media", "pyri_moth.svg"));
        this.islandSeq = 0;
        this.islandPending = new Map();
        this._setHtml(media).catch(e => ext.log.error(`Panel ${info.panel_id}: ${e.stack ?? e}`));
        this.panel.webview.onDidReceiveMessage((m) => this._onMessage(m));
        this.panel.onDidChangeViewState(({ webviewPanel }) => {
            if (!webviewPanel.visible) this._disposeMirrors();
            else if (webviewPanel.active && !ext.overlayOwner) this._claimOverlay();
        });
        this.panel.onDidDispose(() => {
            this.disposed = true;
            this._disposeMirrors();
            ext.panels.delete(info.panel_id);
            if (info.closeable) ext.bridge.close_panel(info.panel_id);
        });
    }

    async _setHtml(media) {
        // pixijs camera view: the tab runs PixiJS and PyRI's pyri_image_view.js (media/image_islands.js)
        const scripts = this.ext.rt.cameraView === "pixijs" ? await this.ext.rt.imageViewScripts() : null;
        this.panel.webview.html = this._html(media, scripts);
    }

    _html(media, imageViewScripts) {
        const webview = this.panel.webview;
        const nonce = crypto.randomBytes(16).toString("base64");
        const rt = this.ext.rt;
        const server = new URL(rt.serverUrl).origin;
        const client = webview.asWebviewUri(vscode.Uri.joinPath(media, "mirror_client.js"));
        const islands = webview.asWebviewUri(vscode.Uri.joinPath(media, "image_islands.js"));
        const vscodeCss = webview.asWebviewUri(vscode.Uri.joinPath(media, "vscode_panel.css"));
        // mjpeg camera view: the <img> streams come from the runtime's MJPEG server.
        // pixijs: PixiJS v8 generates some shader code with new Function, so it needs 'unsafe-eval' (this mode only).
        const imgSrc = [server, rt.mjpeg?.origin, "data:", "blob:", webview.cspSource].filter(Boolean).join(" ");
        const scriptSrc = [`'nonce-${nonce}'`, webview.cspSource, imageViewScripts ? `'unsafe-eval'` : ""].join(" ");
        const csp = [`default-src 'none'`, `style-src 'unsafe-inline' ${webview.cspSource}`, `font-src data:`,
                     `img-src ${imgSrc}`, `script-src ${scriptSrc}`];
        const inline = (code) => code.replace(/<\/script/gi, "<\\/script");
        const imageViewTags = imageViewScripts ? `<script nonce="${nonce}">${inline(imageViewScripts.pixi)}</script>
<script nonce="${nonce}">${inline(imageViewScripts.imageView)}</script>
<script nonce="${nonce}" src="${islands}"></script>` : "";
        return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp.join("; ")}">
<style>${this.ext.css}</style>
<link rel="stylesheet" href="${vscodeCss}">
<style>html, body { height: 100%; margin: 0; padding: 0 }
#mirror { position: relative; height: 100%; overflow: auto } .card-view .card-view-title { width: 9rem }</style>
</head><body>
<div id="mirror" class="pyri-vscode-panel"></div><div id="overlay"></div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
window.addEventListener("error", (e) => vscode.postMessage({ type: "error", message: String(e.message), source: e.filename + ":" + e.lineno }));
</script>
<script nonce="${nonce}" src="${client}"></script>
${imageViewTags}
<script nonce="${nonce}">
const islands = window.PyriImageIslands ? new PyriImageIslands(document.getElementById("mirror")) : null;
const base = ${JSON.stringify(this.ext.rt.serverUrl)};
const clients = {
    panel: new PyriMirrorClient(document.getElementById("mirror"), (m) => vscode.postMessage({ target: "panel", event: m }), base),
    overlay: new PyriMirrorClient(document.getElementById("overlay"), (m) => vscode.postMessage({ target: "overlay", event: m }), base),
};
let reported = false;
// Test hook (test/vscode/suite.cjs): dispatch DOM events on the element with the given text, as a user's input
// would, so they go through the mirror client to the runtime
function testInput({ text, events }) {
    const els = [...document.querySelectorAll("#mirror button, #mirror label, #mirror a, #overlay button, #overlay label, #overlay a")];
    const el = els.find(e => e.textContent.trim() === text);
    if (!el) return vscode.postMessage({ type: "testInputDone", ok: false, text });
    for (const type of events) {
        const init = { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", isPrimary: true };
        el.dispatchEvent(type.startsWith("pointer") ? new PointerEvent(type, init) : new MouseEvent(type, init));
    }
    vscode.postMessage({ type: "testInputDone", ok: true, text });
}
window.addEventListener("message", (e) => {
    if (e.data.testInput) return testInput(e.data.testInput);
    if (e.data.islandFrame) {
        const { id, seq, bytes } = e.data.islandFrame;
        const done = (shown, error) => vscode.postMessage({ type: "islandShown", seq, shown, error });
        return islands ? islands.showFrame(id, bytes).then(done, (err) => done(false, String(err))) : done(false);
    }
    if (e.data.probe === "overlay") {
        // Test hook: what the tab's overlay shows
        const o = document.getElementById("overlay");
        return vscode.postMessage({ type: "probe", nodes: o.getElementsByTagName("*").length,
            modals: [...o.querySelectorAll(".modal-title")].map(t => t.textContent.trim()),
            dialogs: [...o.querySelectorAll(".pyri-dialog-backdrop")].map(b => {
                const d = b.querySelector(".pyri-dialog"), r = d?.getBoundingClientRect();
                return { position: getComputedStyle(b).position, text: d?.textContent.trim().slice(0, 60) ?? "",
                         top: r?.top, bottom: r?.bottom, height: window.innerHeight };
            }) });
    }
    if (e.data.probe === "camera") {
        // Test hook: what the camera views show
        return vscode.postMessage({ type: "probe", mjpeg: [...document.querySelectorAll("#mirror img.pyri-mjpeg-view")]
            .map(i => ({ complete: i.complete, width: i.naturalWidth, src: i.src })), islands: islands?.stats() ?? null });
    }
    clients[e.data.target].handle(e.data.message);
    if (!reported && e.data.target === "panel") {
        reported = true;
        const m = document.getElementById("mirror");
        vscode.postMessage({ type: "rendered", nodes: m.getElementsByTagName("*").length, height: m.scrollHeight,
                             text: m.textContent.replace(/\\s+/g, " ").trim().slice(0, 80),
                             overlayNodes: document.getElementById("overlay").getElementsByTagName("*").length });
    }
});
new ResizeObserver(() => vscode.postMessage({ type: "size", width: window.innerWidth, height: window.innerHeight }))
    .observe(document.body);
vscode.postMessage({ type: "ready" });
</script></body></html>`;
    }

    /** pixijs camera view: show a frame in this tab. Resolves when it's shown (or after a timeout). */
    sendIslandFrame(id, bytes) {
        const seq = ++this.islandSeq;
        return new Promise((resolve) => {
            const timer = setTimeout(() => { this.islandPending.delete(seq); resolve(); }, 2000);
            this.islandPending.set(seq, () => { clearTimeout(timer); resolve(); });
            this.panel.webview.postMessage({ islandFrame: { id, seq, bytes: new Uint8Array(bytes) } });
        });
    }

    /** For the tests: what the camera views show */
    probeCamera() { return this._probe("camera"); }

    /** For the tests: what the tab's overlay shows */
    probeOverlay() { return this._probe("overlay"); }

    _probe(what) {
        return new Promise((resolve) => {
            this._probeResolve = resolve;
            this.panel.webview.postMessage({ probe: what });
        });
    }

    /** For the tests: dispatch events on an element of the webview, found by its text */
    testInput(text, events) {
        return new Promise((resolve) => {
            this._testInputResolve = resolve;
            this.panel.webview.postMessage({ testInput: { text, events } });
        });
    }

    _disposeMirrors() {
        this.panelMirror?.dispose();
        this.panelMirror = null;
        this._setOverlay(false);
        this.rendered = null;
        if (this.ext.overlayOwner === this) {
            // Hand the overlays to another tab that is showing: the active one, else any visible one
            this.ext.overlayOwner = null;
            const views = [...this.ext.panels.values()].filter(v => v !== this && !v.disposed && v.panelMirror);
            (views.find(v => v.panel.active) ?? views.find(v => v.panel.visible))?._claimOverlay();
        }
    }

    /** Show the overlays (dialogs, modals and toasts PyRI adds to <body>, outside the panels) in this tab only */
    _claimOverlay() {
        const ext = this.ext;
        if (ext.overlayOwner !== this) {
            const previous = ext.overlayOwner;
            ext.overlayOwner = this;
            previous?._setOverlay(false);
        }
        this._setOverlay(true);
    }

    _setOverlay(on) {
        const rt = this.ext.rt;
        if (on && !this.overlayMirror && this.panelMirror) {
            this.overlayMirror = new this.ext.DomMirror(rt.window, rt.window.document.body,
                (message) => this.panel.webview.postMessage({ target: "overlay", message }), (n) => rt.isAppNode(n));
        } else if (!on && this.overlayMirror) {
            this.overlayMirror.dispose();
            this.overlayMirror = null;
            // Empty the tab's overlay
            if (!this.disposed) this.panel.webview.postMessage({ target: "overlay", message: { type: "snapshot", rootId: null, children: [] } });
        }
    }

    _onMessage(m) {
        const rt = this.ext.rt;
        if (m.type === "ready") {
            // A new webview document (first show, or shown again after being hidden): start from a snapshot
            this._disposeMirrors();
            this.rendered = null;
            const post = (target) => (message) => this.panel.webview.postMessage({ target, message });
            const root = rt.panelRoot(this.info.panel_id);
            if (!root) return;
            this.panelMirror = new this.ext.DomMirror(rt.window, root, post("panel"));
            if (!this.ext.overlayOwner || this.ext.overlayOwner === this || this.panel.active) this._claimOverlay();
        } else if (m.type === "islandShown") {
            if (m.error) this.ext.log.warn(`Panel ${this.info.panel_id}: image view: ${m.error}`);
            this.islandPending.get(m.seq)?.();
            this.islandPending.delete(m.seq);
        } else if (m.type === "probe") {
            this._probeResolve?.(m);
        } else if (m.type === "testInputDone") {
            this._testInputResolve?.(m);
        } else if (m.type === "rendered") {
            this.rendered = m;
            this.ext.log.info(`Panel ${this.info.panel_id} rendered: ${m.nodes} elements, ${m.height} px: ${m.text}`);
        } else if (m.type === "error") {
            this.ext.log.error(`Panel ${this.info.panel_id} webview error: ${m.message} (${m.source})`);
            this.errors = [...(this.errors ?? []), m];
        } else if (m.type === "size") {
            if (this.panel.active) rt.setViewportSize(m.width, m.height);
        } else if (m.target === "panel") {
            // The overlays a click here opens show in this tab: move them here first
            if (!PASSIVE_EVENTS.has(m.event?.type)) this._claimOverlay();
            this.panelMirror?.handleEvent(m.event);
        } else if (m.target === "overlay") {
            this.overlayMirror?.handleEvent(m.event);
        }
    }
}

// --- pyri: file system (procedures and globals in normal editors)

// PyRI procedures are .py, Blockly procedures .blockly (their Blockly JSON)
const procedureUri = (name, kind = "pyri") =>
    vscode.Uri.from({ scheme: "pyri", path: `/procedures/${name}.${kind === "blockly" ? "blockly" : "py"}` });
const globalUri = (name) => vscode.Uri.from({ scheme: "pyri", path: `/globals/${name}.json` });

function parsePyriUri(uri) {
    const m = uri.path.match(/^\/(procedures|globals)(?:\/(.+?)\.(py|json|blockly))?$/);
    if (!m) return null;
    return { kind: m[1], name: m[2], procedureKind: m[3] === "blockly" ? "blockly" : "pyri" };
}

// A file's mtime is its variable's updated_on, which the variable storage changes on every edit, from anywhere. So
// VS Code reloads an open editor when its procedure or global changes (onDidChangeFile, from the variable
// storage's change notifications), and refuses to save over a change it hasn't loaded.
class PyriFileSystem {
    constructor(ext) {
        this.ext = ext;
        this.emitter = new vscode.EventEmitter();
        this.onDidChangeFile = this.emitter.event;
    }

    watch() { return new vscode.Disposable(() => {}); }

    /** {text, mtime} */
    async _read(uri) {
        const p = parsePyriUri(uri);
        if (!p?.name) throw vscode.FileSystemError.FileNotFound(uri);
        let v;
        try {
            v = await this.ext.call("read_variable", p.kind === "procedures" ? "procedure" : "globals", p.name);
        } catch (e) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        const text = p.kind === "procedures" ? v.value : JSON.stringify(v.value, null, 2) + "\n";
        return { text, mtime: v.updated_on };
    }

    async stat(uri) {
        const p = parsePyriUri(uri);
        if (!p) throw vscode.FileSystemError.FileNotFound(uri);
        if (!p.name) return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 };
        const { text, mtime } = await this._read(uri);
        return { type: vscode.FileType.File, ctime: 0, mtime, size: Buffer.byteLength(text) };
    }

    /** After a reset (or when the change follow restarts): every open pyri: file may have changed */
    fireChangedAllOpen() {
        const uris = new Map();
        for (const doc of vscode.workspace.textDocuments) {
            if (doc.uri.scheme === "pyri") uris.set(doc.uri.toString(), doc.uri);
        }
        for (const group of vscode.window.tabGroups.all) {
            for (const tab of group.tabs) {
                const uri = tab.input?.uri;
                if (uri?.scheme === "pyri") uris.set(uri.toString(), uri);
            }
        }
        if (uris.size) this.emitter.fire([...uris.values()].map(uri => ({ type: vscode.FileChangeType.Changed, uri })));
    }

    async readDirectory(uri) {
        const p = parsePyriUri(uri);
        if (uri.path === "/" || uri.path === "") {
            return [["procedures", vscode.FileType.Directory], ["globals", vscode.FileType.Directory]];
        }
        if (!p || p.name) throw vscode.FileSystemError.FileNotADirectory(uri);
        if (p.kind === "procedures") {
            return (await this.ext.call("list_procedures")).filter(x => x.kind === "pyri" || x.kind === "blockly")
                .map(x => [`${x.name}.${x.kind === "blockly" ? "blockly" : "py"}`, vscode.FileType.File]);
        }
        return flattenGlobals(await this.ext.call("list_globals", true)).map(x => [`${x.name}.json`, vscode.FileType.File]);
    }

    async readFile(uri) { return Buffer.from((await this._read(uri)).text, "utf8"); }

    async writeFile(uri, content, options) {
        const p = parsePyriUri(uri);
        if (!p?.name) throw vscode.FileSystemError.NoPermissions(uri);
        const text = Buffer.from(content).toString("utf8");
        if (p.kind === "procedures") {
            const exists = (await this.ext.call("list_procedures")).some(x => x.name === p.name);
            if (!exists) {
                if (!options.create) throw vscode.FileSystemError.FileNotFound(uri);
                await this.ext.call("new_procedure", p.name, p.procedureKind);
            }
            await this.ext.call("set_procedure", p.name, text);
        } else {
            try {
                JSON.parse(text);
            } catch (e) {
                throw vscode.FileSystemError.NoPermissions(`Not valid JSON: ${e.message}`);
            }
            await this.ext.call("set_global", p.name, text);
        }
        this.emitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
        if (!this.ext.changeNotifications) {
            this.ext.proceduresTree?.refresh();
            this.ext.globalsTree?.refresh();
        }
    }

    async delete(uri) {
        const p = parsePyriUri(uri);
        if (p?.kind !== "procedures" || !p.name) throw vscode.FileSystemError.NoPermissions(uri);
        await this.ext.call("delete_procedure", p.name);
        this.emitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
    }

    createDirectory(uri) { throw vscode.FileSystemError.NoPermissions(uri); }

    /** Rename a procedure or global (the variable storage's rename_variable: the same variable, uid and tags kept).
     * Within its folder only, and a procedure keeps its kind. Never replaces another variable */
    async rename(oldUri, newUri) {
        const a = parsePyriUri(oldUri), b = parsePyriUri(newUri);
        if (!a?.name || !b?.name || a.kind !== b.kind || (a.kind === "procedures" && a.procedureKind !== b.procedureKind)) {
            throw vscode.FileSystemError.NoPermissions(
                "A procedure or global can only be renamed in its own folder, and a procedure keeps its kind");
        }
        if (a.name === b.name) return;
        await this._read(oldUri);  // FileNotFound
        let exists = true;
        try { await this._read(newUri); } catch { exists = false; }
        if (exists) throw vscode.FileSystemError.FileExists(newUri);
        try {
            await this.ext.call("rename_variable", a.kind === "procedures" ? "procedure" : "globals", a.name, b.name);
        } catch (e) {
            throw vscode.FileSystemError.NoPermissions(String(e.message ?? e).split("\n").filter(Boolean).at(-1));
        }
        this.emitter.fire([{ type: vscode.FileChangeType.Deleted, uri: oldUri },
                           { type: vscode.FileChangeType.Created, uri: newUri }]);
        if (!this.ext.changeNotifications) {
            this.ext.proceduresTree?.refresh();
            this.ext.globalsTree?.refresh();
        }
    }
}

// --- Trees

/** The globals of list_globals, with the bundles' members, each once */
function flattenGlobals(nodes) {
    const seen = new Map();
    for (const n of nodes) for (const g of n.type === "bundle" ? n.children : [n]) seen.set(g.name, g);
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

class Tree {
    /** followsChanges: the tree refreshes on variable changes (PyriExtension.onVariableChanges) and polls only when
     * the variable storage has no change notifications */
    constructor(ext, load, toItem, pollMs, followsChanges = false) {
        this.ext = ext;
        this.load = load;
        this.toItem = toItem;
        this.emitter = new vscode.EventEmitter();
        this.onDidChangeTreeData = this.emitter.event;
        this.last = null;
        this.loads = 0;
        if (pollMs) {
            const timer = setInterval(() => {
                if (!(followsChanges && ext.changeNotifications)) this.refresh(true);
            }, pollMs);
            ext.context.subscriptions.push({ dispose: () => clearInterval(timer) });
        }
    }

    /** quiet: only fire when the data changed (polling, change notifications) */
    async refresh(quiet = false) {
        if (!this.ext.loaded) return;
        const load = ++this.loads;
        try {
            const data = await this.load();
            // A later refresh started while this one loaded: its data is newer
            if (load !== this.loads) return;
            const json = JSON.stringify(data);
            if (quiet && json === this.last) return;
            this.last = json;
            this.data = data;
            this.emitter.fire();
        } catch (e) {
            this.ext.log.warn(`Refreshing a tree failed: ${e.message}`);
        }
    }

    async getChildren(element) {
        if (element) return element.children ?? [];
        if (!this.data) {
            await this.ext.ready;
            this.data = await this.load();
            this.last = JSON.stringify(this.data);
        }
        return this.data;
    }

    getTreeItem(element) { return this.toItem(element); }
}

const STATUS_ICONS = {
    ready: ["pass-filled", "testing.iconPassed"], connected: ["circle-filled", "charts.yellow"],
    error: ["error", "testing.iconFailed"], disconnected: ["circle-outline", "disabledForeground"],
};

function registerTrees(ext, context) {
    ext.proceduresTree = new Tree(ext, () => ext.call("list_procedures"), (p) => {
        const item = new vscode.TreeItem(p.name);
        item.description = p.kind === "blockly" ? "Blockly" : "PyRI";
        item.tooltip = p.doc || p.name;
        item.contextValue = `pyriProcedure.${p.kind}`;
        item.iconPath = new vscode.ThemeIcon(p.kind === "blockly" ? "extensions" : "symbol-method");
        item.command = { command: "pyri.openProcedure", title: "Open", arguments: [p] };
        item.resourceUri = p.kind === "pyri" || p.kind === "blockly" ? procedureUri(p.name, p.kind) : undefined;
        return item;
    }, 5000, true);
    // Bundles are folders with their members; quiet globals and bundles show with "Show quiet" (pyri.toggleShowQuiet)
    ext.globalsTree = new Tree(ext, () => ext.call("list_globals", ext.showQuiet), (g) => {
        if (g.type === "bundle") {
            const item = new vscode.TreeItem(g.name, vscode.TreeItemCollapsibleState.Collapsed);
            item.id = `bundle:${g.name}`;
            const n = g.children.length;
            item.description = [`${n} member${n === 1 ? "" : "s"}`, ...g.attribute_tags].join("  ") +
                (g.quiet ? "  (quiet)" : "");
            item.tooltip = `Bundle ${g.name}`;
            item.contextValue = "pyriBundle";
            item.iconPath = new vscode.ThemeIcon(g.attribute_tags.length ? "file-media" : "folder");
            return item;
        }
        const item = new vscode.TreeItem(g.name);
        if (g.member_of) item.id = `${g.member_of}/${g.name}`;
        const value = JSON.stringify(g.value);
        item.description = `${value.length > 40 ? value.slice(0, 40) + "…" : value}  (${g.datatype})`;
        item.tooltip = new vscode.MarkdownString(`**${g.name}** (${g.datatype})\n\n${g.doc ?? ""}` +
            (g.tags?.length ? `\n\nTags: ${g.tags.map(t => "`" + t + "`").join(" ")}` : "")).appendCodeblock(JSON.stringify(g.value, null, 2), "json");
        item.contextValue = "pyriGlobal";
        item.iconPath = new vscode.ThemeIcon("symbol-variable");
        item.command = { command: "pyri.editGlobal", title: "Edit Value", arguments: [g] };
        return item;
    }, 5000, true);
    ext.devicesTree = new Tree(ext, async () => (await ext.call("devices")).devices, (d) => {
        const item = new vscode.TreeItem(d.name);
        item.description = `${d.device} · ${d.status}`;
        item.tooltip = `${d.name} (${d.device})\nStatus: ${d.status}\nState: ${d.flags || "-"}`;
        const [icon, color] = STATUS_ICONS[d.status] ?? STATUS_ICONS.disconnected;
        item.iconPath = new vscode.ThemeIcon(icon, new vscode.ThemeColor(color));
        item.contextValue = "pyriDevice";
        return item;
    }, 1000);
    ext.panelsTree = new Tree(ext, async () => [...ext.rt.panels.values()], (p) => {
        const item = new vscode.TreeItem(p.panel_title);
        item.description = NATIVE_PANELS.has(p.panel_id) ? "also native" : p.component_type;
        item.iconPath = new vscode.ThemeIcon("window");
        item.command = { command: "pyri.showPanel", title: "Show Panel", arguments: [p.panel_id] };
        return item;
    }, 2000);
    for (const [id, tree] of [["pyri.procedures", ext.proceduresTree], ["pyri.globals", ext.globalsTree],
                              ["pyri.devices", ext.devicesTree], ["pyri.panels", ext.panelsTree]]) {
        context.subscriptions.push(vscode.window.createTreeView(id, { treeDataProvider: tree }));
    }
}

// --- Commands

function procedureName(arg) {
    if (typeof arg === "string") return arg;
    if (arg?.name) return arg.name;
    // The active text editor, or the active custom editor (Blockly) tab
    const uri = arg instanceof vscode.Uri ? arg : vscode.window.activeTextEditor?.document.uri ??
        vscode.window.tabGroups.activeTabGroup.activeTab?.input?.uri;
    return uri?.scheme === "pyri" ? parsePyriUri(uri)?.name : undefined;
}

function registerCommands(ext, context) {
    const cmd = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, async (...args) => {
        try {
            return await fn(...args);
        } catch (e) {
            ext.log.error(e.stack ?? String(e));
            vscode.window.showErrorMessage(`PyRI: ${e.message}`);
        }
    }));
    cmd("pyri.showRuntimeLog", () => ext.log.show());
    cmd("pyri.selectConfiguration", async (name) => {
        if (typeof name !== "string") {
            const { configurations } = await ext.call("configurations");
            const pick = await vscode.window.showQuickPick(configurations.map(c => ({
                label: c.name, description: c.is_current ? "current" : "", detail: c.doc || undefined,
            })), { placeHolder: "PyRI configuration" });
            if (!pick) return;
            name = pick.label;
        }
        await ext.call("set_current_configuration", name);
        await ext.updateConfigurationStatus();
    });
    // Quiet globals and bundles (display:quiet, display:quiet_bundle) are hidden until shown, as in the WebUI
    cmd("pyri.toggleShowQuiet", async () => {
        ext.showQuiet = !ext.showQuiet;
        vscode.window.setStatusBarMessage(ext.showQuiet ? "PyRI: showing quiet globals" : "PyRI: hiding quiet globals",
            3000);
        await ext.globalsTree.refresh();
    });
    cmd("pyri.refresh", () => Promise.all([ext.proceduresTree, ext.globalsTree, ext.devicesTree, ext.panelsTree]
        .map(t => t.refresh())));
    const newProcedure = (kind) => async () => {
        const name = await vscode.window.showInputBox({ prompt: `New ${kind === "pyri" ? "PyRI" : "Blockly"} procedure name`,
            validateInput: (v) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(v) ? null : "Use a Python identifier" });
        if (!name) return;
        await ext.call("new_procedure", name, kind);
        await ext.proceduresTree.refresh();
        await ext.call("open_procedure_panel", name);
    };
    cmd("pyri.newPyriProcedure", newProcedure("pyri"));
    cmd("pyri.newBlocklyProcedure", newProcedure("blockly"));
    cmd("pyri.openProcedure", (arg) => ext.call("open_procedure_panel", procedureName(arg)));
    cmd("pyri.runProcedure", async (arg) => {
        const name = procedureName(arg);
        if (!name) throw new Error("No procedure selected");
        // Save first, so the sandbox runs what the editor shows
        for (const doc of vscode.workspace.textDocuments) {
            if (doc.uri.scheme === "pyri" && parsePyriUri(doc.uri)?.kind === "procedures" &&
                parsePyriUri(doc.uri).name === name && doc.isDirty) await doc.save();
        }
        return ext.runProcedure(name);
    });
    cmd("pyri.copyProcedure", async (arg) => {
        const name = procedureName(arg);
        const copy = await vscode.window.showInputBox({ prompt: `Copy procedure ${name} to`, value: `${name}_copy`,
                                                        validateInput: validName });
        if (!copy) return;
        await ext.call("copy_procedure", name, copy);
        await ext.proceduresTree.refresh();
    });
    const validName = (v) => /^[a-zA-Z][a-zA-Z0-9_]*$/.test(v) ? null : "Use a letter, then letters, digits and _";
    // Rename through a WorkspaceEdit, so that open editors follow the file to its new name
    const renameFile = async (from, to) => {
        const edit = new vscode.WorkspaceEdit();
        edit.renameFile(from, to);
        if (!await vscode.workspace.applyEdit(edit)) throw new Error(`Could not rename ${from.path} to ${to.path}`);
    };
    cmd("pyri.renameProcedure", async (arg, newName) => {
        const name = procedureName(arg);
        if (!name) throw new Error("No procedure selected");
        const kind = arg?.kind ?? (await ext.call("list_procedures")).find(p => p.name === name)?.kind ?? "pyri";
        newName ??= await vscode.window.showInputBox({ prompt: `Rename procedure ${name} to`, value: name,
                                                       validateInput: validName });
        if (!newName || newName === name) return;
        await renameFile(procedureUri(name, kind), procedureUri(newName, kind));
        await ext.proceduresTree.refresh();
    });
    cmd("pyri.renameGlobal", async (arg, newName) => {
        const name = arg?.name ?? arg;
        if (!name) throw new Error("No global selected");
        newName ??= await vscode.window.showInputBox({ prompt: `Rename global ${name} to`, value: name,
                                                       validateInput: validName });
        if (!newName || newName === name) return;
        await renameFile(globalUri(name), globalUri(newName));
        await ext.globalsTree.refresh();
    });
    cmd("pyri.deleteProcedure", async (arg, confirmed) => {
        const name = procedureName(arg);
        if (confirmed !== true) {
            const ok = await vscode.window.showWarningMessage(`Delete procedure ${name}?`, { modal: true }, "Delete");
            if (ok !== "Delete") return;
        }
        await ext.call("delete_procedure", name);
        await ext.proceduresTree.refresh();
    });
    cmd("pyri.stopAll", async () => { await ext.ready; ext.bridge.stop_all(); });
    cmd("pyri.editGlobal", async (arg) => {
        const doc = await vscode.workspace.openTextDocument(globalUri(arg?.name ?? arg));
        await vscode.window.showTextDocument(doc, { preview: false });
    });
    cmd("pyri.showPanel", async (panelId) => {
        await ext.ready;
        if (typeof panelId !== "string") {
            const pick = await vscode.window.showQuickPick([...ext.rt.panels.values()].map(p => ({
                label: p.panel_title, description: p.component_type, panelId: p.panel_id })), { placeHolder: "PyRI panel" });
            if (!pick) return;
            panelId = pick.panelId;
        }
        await ext.showPanel(panelId);
    });
}

let extension;

async function activate(context) {
    const ext = extension = new PyriExtension(context);
    ext.fs = new PyriFileSystem(ext);
    context.subscriptions.push(vscode.workspace.registerFileSystemProvider("pyri", ext.fs, { isCaseSensitive: true }));
    ext.blocklyEditor = new BlocklyEditorProvider(ext, repo);
    context.subscriptions.push(vscode.window.registerCustomEditorProvider(BLOCKLY_VIEW_TYPE, ext.blocklyEditor,
        { supportsMultipleEditorsPerDocument: false }));
    registerTrees(ext, context);
    registerCommands(ext, context);
    ext.ready.then(() => Promise.all([ext.proceduresTree, ext.globalsTree, ext.devicesTree, ext.panelsTree]
        .map(t => t.refresh())), () => {});
    // The API is for the tests (test/vscode)
    return { ext, ready: () => ext.ready, procedureUri, globalUri };
}

function deactivate() {
    for (const view of extension?.panels.values() ?? []) view.panel.dispose();
    extension?.rt?.close();
}

module.exports = { activate, deactivate };
