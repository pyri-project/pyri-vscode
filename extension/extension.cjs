// PyRI for VS Code. One shared runtime (runtime/pyri_runtime.mjs: Pyodide + jsdom running the
// PyRI WebUI) in the extension host, shown through:
// - native views: Procedures, User Modules, Globals, Devices and Panels trees, status bar, "PyRI" Output channel;
// - normal editors: pyri:/procedures/<name>.py, pyri:/user_modules/<name>.py and pyri:/globals/<name>.json
//   (FileSystemProvider), with the sandbox's user module load errors as Problems;
// - webview tabs that mirror the other PyRI panels (Jog, Program, Welcome, Cameras, Blockly...) with the DOM mirror.
const vscode = require("vscode");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");

const repo = path.dirname(__dirname);
const { BlocklyEditorProvider, VIEW_TYPE: BLOCKLY_VIEW_TYPE } = require("./blockly_editor.cjs");
const { ImageEditorProvider, VIEW_TYPE: IMAGE_VIEW_TYPE } = require("./image_editor.cjs");
const { ExecutionHighlighter } = require("./execution_highlight.cjs");
const { PyriDebugManager } = require("./debug_adapter.cjs");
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
        this.showQuietDevices = false;
        // True when the variable storage sends change notifications: the procedures and globals trees then
        // refresh on changes instead of polling
        this.changeNotifications = false;
        // The sandbox's messages about user modules that failed to load, on the module files
        this.diagnostics = vscode.languages.createDiagnosticCollection("pyri");
        this.userModuleMessages = [];
        context.subscriptions.push(this.output, this.log, this.status, this.stopStatus, this.configStatus,
                                   this.diagnostics);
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
            // Files the panels save and open (Globals → Export and Import): VS Code's file dialogs
            rt.fileDialogs = {
                save: (filename, data, mimeType) => this.saveFileDialog(filename, data, mimeType),
                open: (accept) => this.openFileDialog(accept),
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
            // pyri-vision's image dialogs (VSCodeWebUIBrowser.open_image_editor)
            rt.on("openImageEditor", (name) => this.openImageEditor(name).catch(e =>
                vscode.window.showErrorMessage(`PyRI: could not open image ${name}: ${e.message}`)));
            rt.on("panelAdded", (info) => {
                this.panelsTree?.refresh();
                // Golden Layout shows a panel added after loading (an editor the user opened): open its tab
                if (this.loaded && !NATIVE_PANELS.has(info.panel_id)) this.showPanel(info.panel_id);
            });
            // Golden Layout selects its initial panels (Welcome) while loading: open no tabs until the user asks
            rt.on("panelSelected", (id) => { if (this.loaded) this.showPanel(id); });
            await rt.start();
            await rt.waitLoaded();
            this.bridge = rt.pyodide.pyimport("pyri_vscode_host.bridge");
            await this.bridge.hook_output();
            // Follow changes to procedures and globals made anywhere (the WebUI, scripts, procedures, Claude Code)
            rt.on("variableChanges", (msg) => this.onVariableChanges(msg));
            Promise.resolve(this.bridge.watch_variable_changes())
                .catch(e => this.log.warn(`Following variable changes stopped: ${e.message}`));
            // Show where procedures run, in the procedure and user module editors
            this.executionHighlighter = new ExecutionHighlighter(this, parsePyriUri, this.blocklyEditor);
            this.context.subscriptions.push(this.executionHighlighter);
            rt.on("executionState", (state) => {
                this.executionHighlighter.update(state);
                this.debugManager?.onExecutionState(state);
            });
            try {
                if (!this.bridge.watch_execution_state()) this.log.info("The WebUI has no execution state monitor");
            } catch (e) {
                this.log.warn(`Following the execution state failed: ${e.message}`);
            }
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
            this.registerSandboxFunctionProviders();
            this.userModulesChanged(0);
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
                ? procedureUri(c.name, c.tags.includes("procedure:blockly") ? "blockly" : "pyri")
                : c.device === "user_module" ? userModuleUri(c.name) : globalUri(c.name);
            const type = c.type === "added" ? vscode.FileChangeType.Created
                : c.type === "deleted" ? vscode.FileChangeType.Deleted : vscode.FileChangeType.Changed;
            events.push({ type, uri });
            // An image global is also its image file (the image editor)
            if (c.device === "globals") {
                for (const ext of ["png", "jpg"]) events.push({ type, uri: globalImageUri(c.name, ext) });
            }
        }
        if (events.length) this.fs.emitter.fire(events);
        if (msg.reset || msg.changes.some(c => c.device === "procedure")) this.proceduresTree?.refresh(true);
        if (msg.reset || msg.changes.some(c => c.device === "globals")) this.globalsTree?.refresh(true);
        if (msg.reset || msg.changes.some(c => c.device === "user_module")) this.userModulesTree?.refresh(true);
        // The sandbox's lists (module procedures, functions, load errors) depend on the user modules and on the
        // procedures' names
        if (msg.reset || msg.changes.some(c => c.device === "user_module" || c.device === "procedure")) {
            this.userModulesChanged();
        }
    }

    // --- User modules: the sandbox's lists that depend on them, refreshed after a change

    /** After a user module (or procedure) changed: refresh the module procedures in the Procedures tree, the
     * Problems, the sandbox functions and the Python stubs. Debounced: a save is often several changes. */
    userModulesChanged(delayMs = 300) {
        clearTimeout(this._userModulesTimer);
        this._userModulesTimer = setTimeout(() => {
            this.userModulesRefresh = Promise.all([
                this.proceduresTree?.refresh(true),
                this.refreshDiagnostics().catch(e => this.log.warn(`User module diagnostics: ${e.message}`)),
                this.loadSandboxFunctions().catch(e => this.log.warn(`Sandbox functions: ${e.message}`)),
                this.writePythonStubs().catch(e => this.log.warn(`Python stubs: ${e.message}`)),
            ]);
        }, delayMs);
    }

    /** The sandbox's getf_user_module_diagnostics as Problems on the module files: each message goes on the line of
     * its module's last traceback frame (File "<user_module name>", line N), else on the first line */
    async refreshDiagnostics() {
        const messages = await this.call("user_module_diagnostics");
        const byUri = new Map();
        for (const msg of messages) {
            const d = parseUserModuleDiagnostic(msg);
            if (!d) {
                this.log.warn(`Sandbox: ${msg}`);
                continue;
            }
            const uri = userModuleUri(d.module);
            const doc = vscode.workspace.textDocuments.find(x => x.uri.toString() === uri.toString());
            const range = (line) => {
                if (doc && line < doc.lineCount) {
                    const l = doc.lineAt(line);
                    return new vscode.Range(line, l.firstNonWhitespaceCharacterIndex, line, l.text.length);
                }
                return new vscode.Range(line, 0, line, 1000);
            };
            const diag = new vscode.Diagnostic(range(d.line), d.message, vscode.DiagnosticSeverity.Error);
            diag.source = "PyRI sandbox";
            // Where it failed in the other user modules it imported
            diag.relatedInformation = d.related.map(r => new vscode.DiagnosticRelatedInformation(
                new vscode.Location(userModuleUri(r.module), new vscode.Range(r.line, 0, r.line, 1000)),
                `In user module ${r.module}`));
            if (!byUri.has(uri.toString())) byUri.set(uri.toString(), [uri, []]);
            byUri.get(uri.toString())[1].push(diag);
        }
        this.diagnostics.clear();
        for (const [uri, diags] of byUri.values()) this.diagnostics.set(uri, diags);
        this.userModuleMessages = messages;
    }

    /** Python stubs for Pylance, in the extension's global storage: pyri/user_module/__init__.pyi (the API of
     * pyri-common's pyri.user_module, from the runtime) and pyri_user_modules/<name>.py (each user module's source),
     * so "from pyri.user_module import ..." and "from pyri_user_modules import other" resolve. With the setting
     * pyri.pylance, the folder is added to python.analysis.extraPaths (see configurePylance). */
    async writePythonStubs() {
        const dir = this.stubsDir = path.join(this.context.globalStorageUri.fsPath, "python-stubs");
        const api = this.bridge.user_module_api_source();
        await fs.mkdir(path.join(dir, "pyri", "user_module"), { recursive: true });
        await fs.mkdir(path.join(dir, "pyri_user_modules"), { recursive: true });
        if (api) await fs.writeFile(path.join(dir, "pyri", "user_module", "__init__.pyi"), api);
        const modulesDir = path.join(dir, "pyri_user_modules");
        const files = new Set(["__init__.py"]);
        await fs.writeFile(path.join(modulesDir, "__init__.py"),
                           "# The PyRI user modules (written by the PyRI VS Code extension)\n");
        for (const m of await this.call("list_user_modules")) {
            const { value } = await this.call("read_variable", "user_module", m.name);
            files.add(`${m.name}.py`);
            await fs.writeFile(path.join(modulesDir, `${m.name}.py`), value);
        }
        for (const f of await fs.readdir(modulesDir)) {
            if (!files.has(f)) await fs.rm(path.join(modulesDir, f), { recursive: true, force: true });
        }
        await this.configurePylance(dir);
    }

    /** Setting pyri.pylance (off by default: no VS Code settings change unless the user turns it on): let Pylance analyze the pyri: documents (python.analysis.supportAllPythonDocuments:
     * it analyzes only file: documents by default) and find the stubs (python.analysis.extraPaths). In the
     * workspace's settings, or the user's if there is no workspace. Only with Pylance installed, once a session
     * (or when the setting is turned on). */
    async configurePylance(dir) {
        if (this._pylanceConfigured || !vscode.workspace.getConfiguration("pyri").get("pylance", false)) return;
        this._pylanceConfigured = true;
        if (!vscode.extensions.getExtension("ms-python.vscode-pylance")) return;
        const cfg = vscode.workspace.getConfiguration("python.analysis");
        const workspace = !!vscode.workspace.workspaceFolders?.length;
        const target = workspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
        const value = (key) => { const i = cfg.inspect(key); return workspace ? i?.workspaceValue : i?.globalValue; };
        const extraPaths = value("extraPaths") ?? [];
        if (!extraPaths.includes(dir)) await cfg.update("extraPaths", [...extraPaths, dir], target);
        if (value("supportAllPythonDocuments") !== true) await cfg.update("supportAllPythonDocuments", true, target);
        this.log.info(`Pylance: added ${dir} to python.analysis.extraPaths`);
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

    // --- Files that the panels save and open

    /** The folder the file dialogs start in: the first workspace folder, or the home folder */
    _dialogFolder() {
        return vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(os.homedir());
    }

    async saveFileDialog(filename, data, mimeType) {
        const ext = path.extname(filename).slice(1);
        const uri = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.joinPath(this._dialogFolder(), filename),
            filters: ext ? { [`${ext.toUpperCase()} files`]: [ext], "All files": ["*"] } : undefined,
            title: "PyRI: Save",
        });
        if (!uri) return false;
        await vscode.workspace.fs.writeFile(uri, data);
        vscode.window.setStatusBarMessage(`PyRI: saved ${uri.fsPath}`, 5000);
        return true;
    }

    async openFileDialog(accept) {
        const exts = accept.split(",").map(s => s.trim()).filter(s => s.startsWith(".")).map(s => s.slice(1));
        const uris = await vscode.window.showOpenDialog({
            defaultUri: this._dialogFolder(),
            canSelectMany: false,
            filters: exts.length ? { "PyRI files": exts, "All files": ["*"] } : undefined,
            title: "PyRI: Open",
        });
        if (!uris || uris.length === 0) return null;
        // A plain Uint8Array: Pyodide can't convert Node's Buffer subclass
        const buf = await vscode.workspace.fs.readFile(uris[0]);
        return { name: path.basename(uris[0].path), data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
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

    /** An image global in the image editor (extension/image_editor.cjs), as pyri:/globals/<name>.png (or .jpg) */
    async openImageEditor(name) {
        const ext = await this.call("global_image_format", name);
        if (!ext) {
            vscode.window.showErrorMessage(`PyRI: ${name} is not a PNG or JPEG image (com.robotraconteur.image.CompressedImage)`);
            return;
        }
        await vscode.commands.executeCommand("vscode.openWith", globalImageUri(name, ext), IMAGE_VIEW_TYPE,
                                             { preview: false });
    }

    /** Open a user module's editor, at the def of one of its functions if given */
    async openUserModule(name, functionName) {
        if (!name) throw new Error("No user module selected");
        const doc = await vscode.workspace.openTextDocument(userModuleUri(name));
        const editor = await vscode.window.showTextDocument(doc, { preview: false });
        const def = new RegExp(`^\\s*(async\\s+)?def\\s+${functionName}\\s*\\(`);
        const line = functionName ? doc.getText().split("\n").findIndex(l => def.test(l)) : -1;
        if (line >= 0) {
            editor.selection = new vscode.Selection(line, 0, line, 0);
            editor.revealRange(new vscode.Range(line, 0, line, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        }
        return editor;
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

    /** The sandbox functions (plugins and user modules): loaded at startup and after user modules change */
    async loadSandboxFunctions() {
        const res = await fetch(new URL("sandbox_functions/all_functions.json", this.rt.serverUrl));
        const funcs = (await res.json()).all_functions;
        this.sandboxFunctions = new Map(funcs.map(f => [f.name, f]));
    }

    registerSandboxFunctionProviders() {
        const selector = { scheme: "pyri", language: "python" };
        const md = (f) => new vscode.MarkdownString().appendCodeblock(f.full_signature, "python").appendMarkdown("\n\n" + f.docstring);
        this.context.subscriptions.push(
            vscode.languages.registerCompletionItemProvider(selector, {
                provideCompletionItems: () => [...(this.sandboxFunctions?.values() ?? [])].map(f => {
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
                    const f = range && this.sandboxFunctions?.get(doc.getText(range));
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
                            const f = m && this.sandboxFunctions?.get(m[1]);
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
// An image global (com.robotraconteur.image.CompressedImage) as its image file: ext "png" or "jpg", its format
const globalImageUri = (name, ext) => vscode.Uri.from({ scheme: "pyri", path: `/globals/${name}.${ext}` });
const COMPRESSED_IMAGE = "com.robotraconteur.image.CompressedImage";
const userModuleUri = (name) => vscode.Uri.from({ scheme: "pyri", path: `/user_modules/${name}.py` });

// The variable storage device of each folder
const FOLDER_DEVICES = { procedures: "procedure", user_modules: "user_module", globals: "globals" };
const FOLDER_EXTENSIONS = { procedures: ["py", "blockly"], user_modules: ["py"], globals: ["json", "png", "jpg"] };

function parsePyriUri(uri) {
    const m = uri.path.match(/^\/(procedures|globals|user_modules)(?:\/(.+?)\.(py|json|blockly|png|jpg))?$/);
    if (!m || (m[3] && !FOLDER_EXTENSIONS[m[1]].includes(m[3]))) return null;
    return { kind: m[1], device: FOLDER_DEVICES[m[1]], name: m[2], procedureKind: m[3] === "blockly" ? "blockly" : "pyri",
             image: m[3] === "png" || m[3] === "jpg" };
}

// A user module's name: a module of the pyri_user_modules package (pyri.sandbox.user_modules.is_valid_module_name)
const validModuleName = (v) => /^[a-z][a-z0-9_]*$/.test(v) && !v.endsWith("_") ? null
    : "Use a lowercase letter, then lowercase letters, digits and _ (not ending with _)";

/** A message of getf_user_module_diagnostics about a user module: {module, line (0-based), message, related}, or
 * null. 'User module "x" failed to load:\n<traceback>' goes on the line of x's last frame (File "<user_module x>",
 * line N), with the error (the traceback's last line) as the message; other messages go on the first line. */
function parseUserModuleDiagnostic(msg) {
    const m = msg.match(/^User module "([^"]+)"(?: failed to load:\n|: )?/);
    if (!m) return null;
    const module = m[1];
    const frames = [...msg.matchAll(/File "<user_module ([^>]+)>", line (\d+)/g)]
        .map(f => ({ module: f[1], line: Math.max(parseInt(f[2]) - 1, 0) }));
    const own = frames.filter(f => f.module === module).at(-1);
    const rest = msg.slice(m[0].length);
    const lines = rest.split("\n").map(l => l.trimEnd()).filter(Boolean);
    const message = msg.includes("failed to load:") ? `Failed to load: ${lines.at(-1) ?? ""}` : rest || msg;
    // The last frame in each other module, innermost last
    const related = [...new Map(frames.filter(f => f.module !== module).map(f => [f.module, f])).values()];
    return { module, line: own?.line ?? 0, message, related };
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

    /** {text, mtime}, or {bytes, mtime} for an image global */
    async _read(uri) {
        const p = parsePyriUri(uri);
        if (!p?.name) throw vscode.FileSystemError.FileNotFound(uri);
        if (p.image) {
            let v;
            try {
                v = await this.ext.call("read_global_image", p.name);
            } catch (e) {
                throw vscode.FileSystemError.FileNotFound(uri);
            }
            return { bytes: Buffer.from(v.b64, "base64"), mtime: v.updated_on };
        }
        let v;
        try {
            v = await this.ext.call("read_variable", p.device, p.name);
        } catch (e) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        const text = p.kind === "globals" ? JSON.stringify(v.value, null, 2) + "\n" : v.value;
        return { text, mtime: v.updated_on };
    }

    async stat(uri) {
        const p = parsePyriUri(uri);
        if (!p) throw vscode.FileSystemError.FileNotFound(uri);
        if (!p.name) return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 };
        const { text, bytes, mtime } = await this._read(uri);
        return { type: vscode.FileType.File, ctime: 0, mtime, size: bytes ? bytes.length : Buffer.byteLength(text) };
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
            return Object.keys(FOLDER_DEVICES).map(f => [f, vscode.FileType.Directory]);
        }
        if (!p || p.name) throw vscode.FileSystemError.FileNotADirectory(uri);
        if (p.kind === "procedures") {
            return (await this.ext.call("list_procedures")).filter(x => x.kind === "pyri" || x.kind === "blockly")
                .map(x => [`${x.name}.${x.kind === "blockly" ? "blockly" : "py"}`, vscode.FileType.File]);
        }
        if (p.kind === "user_modules") {
            return (await this.ext.call("list_user_modules")).map(x => [`${x.name}.py`, vscode.FileType.File]);
        }
        return flattenGlobals(await this.ext.call("list_globals", true)).map(x => [`${x.name}.json`, vscode.FileType.File]);
    }

    async readFile(uri) {
        const r = await this._read(uri);
        return r.bytes ?? Buffer.from(r.text, "utf8");
    }

    async writeFile(uri, content, options) {
        const p = parsePyriUri(uri);
        if (!p?.name) throw vscode.FileSystemError.NoPermissions(uri);
        const text = Buffer.from(content).toString("utf8");
        if (p.image) {
            // The image editor's Save: the image global's new image (an image global isn't made by a write)
            try {
                await this.ext.call("write_global_image", p.name, Buffer.from(content).toString("base64"));
            } catch (e) {
                throw vscode.FileSystemError.NoPermissions(`Saving image ${p.name} failed: ${e.message}`);
            }
        } else if (p.kind === "procedures") {
            const exists = (await this.ext.call("list_procedures")).some(x => x.name === p.name);
            if (!exists) {
                if (!options.create) throw vscode.FileSystemError.FileNotFound(uri);
                await this.ext.call("new_procedure", p.name, p.procedureKind);
            }
            await this.ext.call("set_procedure", p.name, text);
        } else if (p.kind === "user_modules") {
            const exists = (await this.ext.call("list_user_modules")).some(x => x.name === p.name);
            if (exists) {
                await this.ext.call("set_user_module", p.name, text);
            } else {
                if (!options.create) throw vscode.FileSystemError.FileNotFound(uri);
                const invalid = validModuleName(p.name);
                if (invalid) throw vscode.FileSystemError.NoPermissions(`Invalid user module name ${p.name}: ${invalid}`);
                await this.ext.call("new_user_module", p.name, text);
            }
        } else {
            try {
                JSON.parse(text);
            } catch (e) {
                throw vscode.FileSystemError.NoPermissions(`Not valid JSON: ${e.message}`);
            }
            await this.ext.call("set_global", p.name, text);
        }
        this.emitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
        this._changed(p);
    }

    /** After a change made here: refresh the trees, unless the change notifications will */
    _changed(p) {
        if (!this.ext.changeNotifications) {
            this.ext.proceduresTree?.refresh();
            this.ext.globalsTree?.refresh();
            this.ext.userModulesTree?.refresh();
        }
        // Problems right after a save (the change notification refreshes them again, debounced)
        if (p.kind !== "globals") this.ext.userModulesChanged();
    }

    async delete(uri) {
        const p = parsePyriUri(uri);
        if (!p?.name || p.kind === "globals") throw vscode.FileSystemError.NoPermissions(uri);
        await this.ext.call(p.kind === "procedures" ? "delete_procedure" : "delete_user_module", p.name);
        this.emitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
        this._changed(p);
    }

    createDirectory(uri) { throw vscode.FileSystemError.NoPermissions(uri); }

    /** Rename a procedure or global (the variable storage's rename_variable: the same variable, uid and tags kept).
     * Within its folder only, and a procedure keeps its kind. Never replaces another variable */
    async rename(oldUri, newUri) {
        const a = parsePyriUri(oldUri), b = parsePyriUri(newUri);
        if (!a?.name || !b?.name || a.kind !== b.kind || (a.kind === "procedures" && a.procedureKind !== b.procedureKind)) {
            throw vscode.FileSystemError.NoPermissions(
                "A procedure, user module or global can only be renamed in its own folder, and a procedure keeps its kind");
        }
        if (a.name === b.name) return;
        await this._read(oldUri);  // FileNotFound
        let exists = true;
        try { await this._read(newUri); } catch { exists = false; }
        if (exists) throw vscode.FileSystemError.FileExists(newUri);
        try {
            await this.ext.call("rename_variable", a.device, a.name, b.name);
        } catch (e) {
            throw vscode.FileSystemError.NoPermissions(String(e.message ?? e).split("\n").filter(Boolean).at(-1));
        }
        this.emitter.fire([{ type: vscode.FileChangeType.Deleted, uri: oldUri },
                           { type: vscode.FileChangeType.Created, uri: newUri }]);
        this._changed(a);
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

/** The stored procedures, then the user modules' procedures (from the sandbox; none if it can't be reached) */
async function listProcedures(ext) {
    const stored = await ext.call("list_procedures");
    let modules = [];
    try {
        modules = await ext.call("module_procedures");
        // A module that isn't stored comes from an installed Python package (an extension module, entry point
        // pyri.user_modules): it runs, but has no pyri: file to open
        const storedModules = new Set((await ext.call("list_user_modules")).map(m => m.name));
        for (const p of modules) p.extensionModule = !storedModules.has(p.module);
    } catch (e) {
        ext.log.warn(`Listing the user module procedures failed: ${e.message}`);
    }
    return [...stored, ...modules];
}

function registerTrees(ext, context) {
    ext.proceduresTree = new Tree(ext, () => listProcedures(ext), (p) => {
        if (p.kind === "module") {
            // A user module's @procedure: runs as module.name; opens the module at its def
            const item = new vscode.TreeItem(p.name);
            const params = p.parameters.map(x => `${x.name}: ${x.type}`).join(", ");
            item.description = `${p.extensionModule ? "Extension module" : "User module"}${params ? ` (${params})` : ""}`;
            item.tooltip = p.doc || p.name;
            item.contextValue = p.parameters.length ? "pyriModuleProcedure.params" : "pyriModuleProcedure";
            item.iconPath = new vscode.ThemeIcon("symbol-module");
            item.command = { command: "pyri.openProcedure", title: "Open", arguments: [p] };
            return item;
        }
        const item = new vscode.TreeItem(p.name);
        item.description = p.kind === "blockly" ? "Blockly" : "PyRI";
        item.tooltip = p.doc || p.name;
        item.contextValue = `pyriProcedure.${p.kind}`;
        item.iconPath = new vscode.ThemeIcon(p.kind === "blockly" ? "extensions" : "symbol-method");
        item.command = { command: "pyri.openProcedure", title: "Open", arguments: [p] };
        item.resourceUri = p.kind === "pyri" || p.kind === "blockly" ? procedureUri(p.name, p.kind) : undefined;
        return item;
    }, 5000, true);
    ext.userModulesTree = new Tree(ext, () => ext.call("list_user_modules"), (m) => {
        const item = new vscode.TreeItem(m.name);
        item.tooltip = `User module ${m.name} (pyri_user_modules.${m.name})`;
        item.contextValue = "pyriUserModule";
        item.iconPath = new vscode.ThemeIcon("file-code");
        // The resource URI shows the module's Problems on the item
        item.resourceUri = userModuleUri(m.name);
        item.command = { command: "pyri.openUserModule", title: "Open", arguments: [m] };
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
        // A large value (such as an image) comes as a summary, not the value
        const value = g.summary ?? JSON.stringify(g.value);
        item.description = `${value.length > 40 ? value.slice(0, 40) + "…" : value}  (${g.datatype})`;
        const tooltip = new vscode.MarkdownString(`**${g.name}** (${g.datatype})\n\n${g.doc ?? ""}` +
            (g.tags?.length ? `\n\nTags: ${g.tags.map(t => "`" + t + "`").join(" ")}` : ""));
        if (g.summary) tooltip.appendMarkdown(`\n\n${g.summary}`);
        else tooltip.appendCodeblock(JSON.stringify(g.value, null, 2), "json");
        item.tooltip = tooltip;
        item.contextValue = "pyriGlobal";
        item.iconPath = new vscode.ThemeIcon("symbol-variable");
        item.command = { command: "pyri.editGlobal", title: "Edit Value", arguments: [g] };
        return item;
    }, 5000, true);
    ext.devicesTree = new Tree(ext, async () => (await ext.call("devices", ext.showQuietDevices)).devices, (d) => {
        const item = new vscode.TreeItem(d.name);
        item.description = `${d.device} · ${d.status}`;
        item.tooltip = `${d.name} (${d.device})\nStatus: ${d.status}\nState: ${d.flags || "-"}` +
            (d.tags?.length ? `\nTags: ${d.tags.join(" ")}` : "");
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
    for (const [id, tree] of [["pyri.procedures", ext.proceduresTree], ["pyri.userModules", ext.userModulesTree],
                              ["pyri.globals", ext.globalsTree],
                              ["pyri.devices", ext.devicesTree], ["pyri.panels", ext.panelsTree]]) {
        // Globals: several can be selected, to export them together
        context.subscriptions.push(vscode.window.createTreeView(id, { treeDataProvider: tree,
                                                                      canSelectMany: id === "pyri.globals" }));
    }
}

// --- Commands

/** One of a user module's procedures (module.name), picked if it has several; undefined if it has none */
async function pickModuleProcedure(ext, module) {
    const procs = (await ext.call("module_procedures")).filter(p => p.module === module);
    if (!procs.length) {
        vscode.window.showWarningMessage(`PyRI: user module ${module} has no @procedure (or didn't load: see Problems)`);
        return undefined;
    }
    if (procs.length === 1) return procs[0].name;
    return (await vscode.window.showQuickPick(procs.map(p => ({ label: p.name, detail: p.doc || undefined })),
                                              { placeHolder: "Run procedure" }))?.label;
}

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
    // Quiet devices (display:quiet, such as PyRI's own services) are hidden while ready, as in the WebUI
    cmd("pyri.toggleShowQuietDevices", async () => {
        ext.showQuietDevices = !ext.showQuietDevices;
        vscode.window.setStatusBarMessage(ext.showQuietDevices ? "PyRI: showing quiet devices" :
            "PyRI: hiding quiet devices", 3000);
        await ext.devicesTree.refresh();
    });
    cmd("pyri.refresh", () => Promise.all([ext.proceduresTree, ext.userModulesTree, ext.globalsTree, ext.devicesTree,
                                           ext.panelsTree].map(t => t.refresh())));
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
    cmd("pyri.openProcedure", async (arg) => {
        // A user module's procedure: open the module at its def
        if (arg?.kind === "module") {
            if (arg.extensionModule) {
                vscode.window.showInformationMessage(`PyRI: ${arg.name} is in the extension module ${arg.module}, `
                    + "from an installed Python package. It can be run here, and is edited in its package's source.");
                return undefined;
            }
            return ext.openUserModule(arg.module, arg.name.slice(arg.module.length + 1));
        }
        return ext.call("open_procedure_panel", procedureName(arg));
    });
    cmd("pyri.runProcedure", async (arg) => {
        let name = procedureName(arg);
        // From a user module's editor (its title's Run): one of the module's procedures
        const uri = arg instanceof vscode.Uri ? arg : typeof arg === "string" || arg?.name ? undefined
            : vscode.window.activeTextEditor?.document.uri;
        const fromModule = uri?.scheme === "pyri" && parsePyriUri(uri)?.kind === "user_modules";
        if (!name) throw new Error("No procedure selected");
        // Save first, so the sandbox runs what the editors show: the procedure, or for a module procedure the user
        // modules, which the sandbox loads for each run
        const module = fromModule || name.includes(".");
        for (const doc of vscode.workspace.textDocuments) {
            const d = doc.uri.scheme === "pyri" && doc.isDirty && parsePyriUri(doc.uri);
            if (d && (module ? d.kind === "user_modules" : d.kind === "procedures" && d.name === name)) await doc.save();
        }
        if (fromModule) {
            name = await pickModuleProcedure(ext, name);
            if (!name) return undefined;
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
        // From the tree's menu, the second argument is the selection (canSelectMany), not a name
        if (typeof newName !== "string") newName = undefined;
        const name = arg?.name ?? arg;
        if (!name) throw new Error("No global selected");
        newName ??= await vscode.window.showInputBox({ prompt: `Rename global ${name} to`, value: name,
                                                       validateInput: validName });
        if (!newName || newName === name) return;
        await renameFile(globalUri(name), globalUri(newName));
        await ext.globalsTree.refresh();
    });
    // Globals as files: the variable storage converts (its format plugins), the files go through workspace.fs
    // From a tree item's menu: (clicked item, selected items); from the view's title: no arguments (all globals).
    // options (for tests and scripts): { uri, format }
    cmd("pyri.exportGlobals", async (node, selected, options = {}) => {
        const items = Array.isArray(selected) && selected.length ? selected : (node?.type ? [node] : []);
        const names = items.filter(i => i.type === "global").map(i => i.name);
        const bundles = items.filter(i => i.type === "bundle").map(i => i.name);
        const all = items.length === 0;
        const list = await ext.call("globals_to_export", JSON.stringify(names), JSON.stringify(bundles));
        if (!list.length) {
            vscode.window.showInformationMessage("PyRI: there are no globals to export");
            return undefined;
        }
        const datatypes = [...new Set(list.map(g => g.datatype))];
        const formats = (await ext.call("variable_formats", JSON.stringify(datatypes)))
            .filter(f => f.can_export && (list.length === 1 || f.multiple));
        if (!formats.length) throw new Error("No file format can hold these globals together: export them one at a time");
        let format = options.format;
        if (!format) {
            const picks = formats.map(f => ({ label: f.display_name, description: f.extensions.join(" "), format: f.format }));
            picks.sort((a, b) => (b.format === "rr-json") - (a.format === "rr-json"));
            const what = all ? "all globals" : list.length === 1 ? list[0].name : `${list.length} globals`;
            format = picks.length === 1 ? picks[0].format
                : (await vscode.window.showQuickPick(picks, { placeHolder: `Export ${what} as` }))?.format;
            if (!format) return undefined;
        }
        const file = await ext.call("export_globals", JSON.stringify(all ? [] : list.map(g => g.name)), format);
        let uri = options.uri;
        if (!uri) {
            const ext_ = path.extname(file.filename).slice(1);
            uri = await vscode.window.showSaveDialog({
                defaultUri: vscode.Uri.joinPath(ext._dialogFolder(), file.filename),
                filters: ext_ ? { [`${ext_.toUpperCase()} files`]: [ext_], "All files": ["*"] } : undefined,
                title: "PyRI: Export Globals",
            });
            if (!uri) return undefined;
        }
        await vscode.workspace.fs.writeFile(uri, file.data);
        vscode.window.setStatusBarMessage(`PyRI: exported ${list.length} global${list.length === 1 ? "" : "s"} to ${path.basename(uri.path)}`, 5000);
        return uri;
    });
    // The details of imported globals, for a file that doesn't have them: {} for the defaults, undefined if canceled
    const askImportDetails = async (filename) => {
        const pick = await vscode.window.showQuickPick(
            [{ label: "Use the defaults", description: "No documentation or tags, normal, read and write", set: false },
             { label: "Set the details...", description: "Documentation, tags, persistence and protection", set: true }],
            { placeHolder: `${filename} doesn't have the globals' details` });
        if (!pick) return undefined;
        if (!pick.set) return {};
        const doc = await vscode.window.showInputBox({ prompt: "Documentation of the imported globals" });
        if (doc === undefined) return undefined;
        const tags = await vscode.window.showInputBox({
            prompt: "Tags, separated by commas (tags that aren't defined are left out)" });
        if (tags === undefined) return undefined;
        const persistence = (await vscode.window.showQuickPick(
            [{ label: "Normal", value: "normal" }, { label: "Temporary", value: "temporary" },
             { label: "Persistent", value: "persistent" }], { placeHolder: "Persistence" }))?.value;
        if (!persistence) return undefined;
        const protection = (await vscode.window.showQuickPick(
            [{ label: "Read and write", value: "read_write" }, { label: "Read only", value: "read_only" },
             { label: "Private", value: "private" }], { placeHolder: "Protection" }))?.value;
        if (!protection) return undefined;
        return { doc, tags: tags.split(/[,\s]+/).filter(Boolean), persistence, default_protection: protection };
    };
    // options (for tests and scripts): { format, name, datatype, overwrite, split, details, confirmed }. details: the
    // details of a file without them ({doc, tags, persistence, default_protection}; {} for the defaults). Returns the
    // import's result
    cmd("pyri.importGlobals", async (uri, options = {}) => {
        if (!(uri instanceof vscode.Uri)) uri = undefined;
        const formats = (await ext.call("variable_formats", "[]")).filter(f => f.can_import);
        if (!uri) {
            const exts = [...new Set(formats.flatMap(f => f.extensions.map(e => e.slice(1))))];
            const uris = await vscode.window.showOpenDialog({
                defaultUri: ext._dialogFolder(), canSelectMany: false, title: "PyRI: Import Globals",
                filters: { "PyRI variable files": exts, "All files": ["*"] },
            });
            if (!uris?.length) return undefined;
            uri = uris[0];
        }
        const buf = await vscode.workspace.fs.readFile(uri);
        const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        const filename = path.basename(uri.path);
        const extension = path.extname(filename).toLowerCase();
        let format = options.format ?? formats.find(f => f.extensions.map(e => e.toLowerCase()).includes(extension))?.format;
        if (!format) {
            format = (await vscode.window.showQuickPick(
                formats.map(f => ({ label: f.display_name, description: f.extensions.join(" "), format: f.format })),
                { placeHolder: `The format of ${filename}` }))?.format;
            if (!format) return undefined;
        }
        const info = formats.find(f => f.format === format);
        if (!info) throw new Error(`Unknown format ${format}`);
        let datatype = options.datatype ?? "";
        if (info.needs_datatype && !datatype) {
            datatype = await vscode.window.showQuickPick(info.import_datatypes,
                { placeHolder: `The data type of ${filename} (${info.display_name} files don't say)` });
            if (!datatype) return undefined;
        }
        let name = options.name ?? "";
        let overwrite = options.overwrite ?? false;
        const importOptions = {};
        const check = () => ext.call("import_globals", data, filename, format, name, datatype, overwrite, true,
                                     JSON.stringify(importOptions));
        let res = await check();
        // A file that doesn't give its datatype (plain JSON)
        if (res.flags?.needs_datatype && !datatype) {
            const other = "Other type...";
            const simple = [...new Set(formats.flatMap(f => f.import_datatypes))];
            datatype = await vscode.window.showQuickPick([...simple, other],
                { placeHolder: `The data type of ${filename} (the file doesn't say)` });
            if (datatype === other) {
                datatype = await vscode.window.showInputBox({ prompt: "A Robot Raconteur type",
                                                              placeHolder: "com.robotraconteur.geometry.Pose" });
            }
            if (!datatype) return undefined;
            res = await check();
        }
        // A map of values from elsewhere: one global per entry, or one global
        if (res.flags?.map) {
            let split = options.split;
            if (split === undefined) {
                split = (await vscode.window.showQuickPick(
                    [{ label: "One global per entry", split: true },
                     { label: "One global", description: "varvalue{string}", split: false }],
                    { placeHolder: `${filename} is a map of values` }))?.split;
                if (split === undefined) return undefined;
            }
            if (!split) {
                importOptions.split = false;
                res = await check();
            }
        }
        // A file without PyRI's details (doc, tags, persistence, protection)
        if (res.ok && res.flags?.metadata === false) {
            const details = options.details ?? await askImportDetails(filename);
            if (details === undefined) return undefined;
            if (Object.keys(details).length) {
                Object.assign(importOptions, details);
                res = await check();
            }
        }
        // A file of one variable: confirm its name
        if (options.name === undefined && res.items.length === 1) {
            const n = await vscode.window.showInputBox({ prompt: `Import ${filename} as global`,
                                                         value: res.items[0].name, validateInput: validName });
            if (!n) return undefined;
            if (n !== res.items[0].name) {
                name = n;
                res = await check();
            }
        }
        // Globals that exist: skip or replace
        if (options.overwrite === undefined && res.items.some(i => i.exists)) {
            const existing = res.items.filter(i => i.exists).map(i => i.name);
            const pick = await vscode.window.showQuickPick(
                [{ label: "Skip", description: "Keep the globals that exist", overwrite: false },
                 { label: "Replace", description: "Replace them with the file's", overwrite: true }],
                { placeHolder: `${existing.length === 1 ? existing[0] + " exists" : existing.length + " globals exist"}` });
            if (!pick) return undefined;
            if (pick.overwrite) {
                overwrite = true;
                res = await check();
            }
        }
        if (!res.ok) throw new Error(`Can't import ${filename}: ${res.summary.replace(/\n/g, "; ")}`);
        if (!res.items.some(i => i.action === "add" || i.action === "overwrite")) {
            vscode.window.showInformationMessage(`PyRI: nothing to import from ${filename}: ${res.summary.replace(/\n/g, "; ")}`);
            return res;
        }
        if (options.confirmed !== true) {
            const ok = await vscode.window.showInformationMessage(`Import globals from ${filename}?`,
                { modal: true, detail: res.summary }, "Import");
            if (ok !== "Import") return undefined;
        }
        res = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `PyRI: importing ${filename}` },
            () => ext.call("import_globals", data, filename, format, name, datatype, overwrite, false,
                           JSON.stringify(importOptions)));
        await ext.globalsTree.refresh();
        if (!res.ok) throw new Error(`Importing ${filename} failed: ${res.summary.replace(/\n/g, "; ")}`);
        vscode.window.showInformationMessage(`PyRI: ${res.summary.split("\n")[0]} (${filename})`);
        return res;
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
    // User modules: pyri:/user_modules/<name>.py
    const moduleName = (arg) => {
        if (typeof arg === "string") return arg;
        if (arg?.name) return arg.name;
        const uri = arg instanceof vscode.Uri ? arg : vscode.window.activeTextEditor?.document.uri;
        const p = uri?.scheme === "pyri" ? parsePyriUri(uri) : null;
        return p?.kind === "user_modules" ? p.name : undefined;
    };
    const moduleExists = async (name) => (await ext.call("list_user_modules")).some(m => m.name === name);
    const newModuleName = (prompt, value) => vscode.window.showInputBox({ prompt, value, validateInput: validModuleName });
    cmd("pyri.newUserModule", async (name) => {
        if (typeof name !== "string") name = await newModuleName("New user module name");
        if (!name) return;
        if (validModuleName(name)) throw new Error(validModuleName(name));
        if (await moduleExists(name)) throw new Error(`User module ${name} already exists`);
        await ext.call("new_user_module", name);
        await ext.userModulesTree.refresh();
        ext.userModulesChanged();
        await ext.openUserModule(name);
    });
    cmd("pyri.openUserModule", (arg) => ext.openUserModule(moduleName(arg)));
    cmd("pyri.copyUserModule", async (arg, copy) => {
        const name = moduleName(arg);
        if (!name) throw new Error("No user module selected");
        copy ??= await newModuleName(`Copy user module ${name} to`, `${name}_copy`);
        if (!copy) return;
        if (await moduleExists(copy)) throw new Error(`User module ${copy} already exists`);
        await ext.call("copy_user_module", name, copy);
        await ext.userModulesTree.refresh();
        ext.userModulesChanged();
    });
    cmd("pyri.renameUserModule", async (arg, newName) => {
        const name = moduleName(arg);
        if (!name) throw new Error("No user module selected");
        newName ??= await newModuleName(`Rename user module ${name} to`, name);
        if (!newName || newName === name) return;
        if (validModuleName(newName)) throw new Error(validModuleName(newName));
        await renameFile(userModuleUri(name), userModuleUri(newName));
        await ext.userModulesTree.refresh();
    });
    cmd("pyri.deleteUserModule", async (arg, confirmed) => {
        const name = moduleName(arg);
        if (!name) throw new Error("No user module selected");
        if (confirmed !== true) {
            const ok = await vscode.window.showWarningMessage(
                `Delete user module ${name}? Procedures and modules that use it will fail.`, { modal: true }, "Delete");
            if (ok !== "Delete") return;
        }
        await ext.fs.delete(userModuleUri(name));
        await ext.userModulesTree.refresh();
    });
    cmd("pyri.editGlobal", async (arg) => {
        // An image opens in the image editor; other globals as JSON
        if (arg?.datatype === COMPRESSED_IMAGE) return ext.openImageEditor(arg.name);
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
    ext.imageEditor = new ImageEditorProvider(ext, repo);
    context.subscriptions.push(vscode.window.registerCustomEditorProvider(IMAGE_VIEW_TYPE, ext.imageEditor,
        { supportsMultipleEditorsPerDocument: false, webviewOptions: { retainContextWhenHidden: true } }));
    registerTrees(ext, context);
    registerCommands(ext, context);
    // The PyRI debugger (debug type "pyri")
    ext.debugManager = new PyriDebugManager(ext, parsePyriUri);
    ext.debugManager.register(context);
    // Turning pyri.pylance on applies it now
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("pyri.pylance") && ext.loaded) ext.userModulesChanged(0);
    }));
    ext.ready.then(() => Promise.all([ext.proceduresTree, ext.userModulesTree, ext.globalsTree, ext.devicesTree,
                                      ext.panelsTree].map(t => t.refresh())), () => {});
    // The API is for the tests (test/vscode)
    return { ext, ready: () => ext.ready, procedureUri, globalUri, globalImageUri, userModuleUri, parseUserModuleDiagnostic };
}

function deactivate() {
    for (const view of extension?.panels.values() ?? []) view.panel.dispose();
    extension?.rt?.close();
}

module.exports = { activate, deactivate };
