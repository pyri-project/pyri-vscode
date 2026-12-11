// PyRI Blockly editor: a VS Code custom text editor for pyri:/procedures/<name>.blockly. A parallel JS
// implementation of the WebUI's Blockly editor (pyri_blockly_workspace.js + procedure_blockly_component.py), with
// Blockly running in the webview instead of mirrored. The text document holds the procedure's Blockly JSON, so dirty
// state, Save, Revert and Undo are VS Code's own; the pyri: file system stores it in variable_storage.
const vscode = require("vscode");
const path = require("node:path");
const crypto = require("node:crypto");

const VIEW_TYPE = "pyri.blocklyEditor";
// The breakpoints of the Blockly procedures, {document uri: [block ids]}, kept in the workspace state as VS Code keeps
// its text breakpoints. They apply while a PyRI debug session is attached (extension/debug_adapter.cjs).
const BREAKPOINTS_KEY = "pyri.blocklyBreakpoints";

class BlocklyEditorProvider {
    constructor(ext, repo) {
        this.ext = ext;
        this.media = vscode.Uri.file(path.join(repo, "media"));
        this.editors = new Map(); // document uri -> {panel, state}
        this._resources = null;
    }

    /** The Blockly procedures' breakpoints: {document uri: [block ids]} */
    allBreakpoints() {
        return { ...(this.ext.context.workspaceState.get(BREAKPOINTS_KEY) ?? {}) };
    }

    _setBreakpoints(uri, ids) {
        const all = this.allBreakpoints();
        if (ids.length) all[uri.toString()] = ids;
        else delete all[uri.toString()];
        this.ext.context.workspaceState.update(BREAKPOINTS_KEY, all);
        this.ext.debugManager?.blocklyBreakpointsChanged(uri, ids);
    }

    /** Blockly, the PyRI block definitions and the toolbox, from pyri-webui-server (fetched once) */
    resources() {
        if (!this._resources) {
            this._resources = (async () => {
                await this.ext.ready;
                const server = this.ext.rt.serverUrl;
                const get = async (p) => {
                    const r = await fetch(new URL(p, server), { cache: "no-store" });
                    if (!r.ok) throw new Error(`Could not get ${p}: HTTP ${r.status}`);
                    return r.text();
                };
                const [blockly, blocks, toolbox] = await Promise.all([
                    get("deps/blockly/blockly.min.js"), get("blockly_blocks/pyri_blocks.json"),
                    get("blockly_blocks/toolbox.json")]);
                return { blockly, blocks: JSON.parse(blocks), toolbox: JSON.parse(toolbox),
                         media: new URL("deps/blockly/media/", server).href };
            })();
            this._resources.catch(() => { this._resources = null; });
        }
        return this._resources;
    }

    async resolveCustomTextEditor(document, panel) {
        // highlight: the last execution highlight (replayed when the webview reloads); highlighted: what the webview
        // last reported it shows, for the tests
        const state = { loaded: null, errors: [], testResolve: null, highlight: null, highlighted: null, post: null };
        this.editors.set(document.uri.toString(), { panel, state });
        panel.webview.options = { enableScripts: true, localResourceRoots: [this.media] };
        try {
            panel.webview.html = this._html(panel.webview, await this.resources());
        } catch (e) {
            panel.webview.html = `<p>PyRI Blockly editor: ${String(e.message).replace(/</g, "&lt;")}</p>`;
            throw e;
        }

        const post = state.post = (m) => panel.webview.postMessage(m);
        const subs = [
            panel.webview.onDidReceiveMessage(async (m) => {
                if (m.type === "ready") {
                    post({ type: "load", text: document.getText() });
                    post({ type: "breakpoints", ids: this.allBreakpoints()[document.uri.toString()] ?? [] });
                    if (state.highlight) post({ type: "highlight", ...state.highlight });
                } else if (m.type === "breakpoints") {
                    state.breakpoints = m.ids;
                    this._setBreakpoints(document.uri, m.ids);
                } else if (m.type === "highlighted") {
                    state.highlighted = m;
                } else if (m.type === "edit") {
                    if (m.text === document.getText()) return;
                    const edit = new vscode.WorkspaceEdit();
                    edit.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), m.text);
                    await vscode.workspace.applyEdit(edit);
                } else if (m.type === "loaded") {
                    state.loaded = m;
                } else if (m.type === "loadError" || m.type === "error") {
                    state.errors.push(m);
                    this.ext.log.error(`Blockly editor ${document.uri.path}: ${m.message}`);
                    if (m.type === "loadError") {
                        vscode.window.showErrorMessage(`PyRI: could not load ${document.uri.path} in Blockly: ${m.message}`);
                    }
                } else if (m.type === "testDone") {
                    state.testResolve?.(m);
                }
            }),
            // Undo, revert, or a change from another editor: reload the workspace (the webview skips its own edits)
            vscode.workspace.onDidChangeTextDocument((e) => {
                if (e.document.uri.toString() === document.uri.toString() && e.contentChanges.length) {
                    post({ type: "load", text: document.getText() });
                }
            }),
        ];
        panel.onDidDispose(() => {
            subs.forEach(s => s.dispose());
            this.editors.delete(document.uri.toString());
        });
        // A procedure may be running already
        this.ext.executionHighlighter?.applyBlockly();
        // Test hook: the block context menu's Add/Remove Breakpoint
        state.testToggleBreakpoint = (id) => post({ type: "testToggleBreakpoint", id });
        state.testAddPrint = (text) => new Promise((resolve) => {
            state.testResolve = resolve;
            post({ type: "testAddPrint", text });
        });
    }

    /** Show the running procedure's blocks (extension/execution_highlight.cjs) in the editor of uri (a string):
     * highlight is {kind, ids: [block ids to highlight], current: block id or null, warning: text or null} */
    highlight(uri, highlight) {
        const e = this.editors.get(uri);
        if (!e) return;
        const prev = e.state.highlight;
        if (prev && JSON.stringify(prev) === JSON.stringify(highlight)) return;
        e.state.highlight = highlight;
        e.state.post?.({ type: "highlight", ...highlight });
    }

    _html(webview, res) {
        const nonce = crypto.randomBytes(16).toString("base64");
        const server = new URL(this.ext.rt.serverUrl).origin;
        const script = webview.asWebviewUri(vscode.Uri.joinPath(this.media, "blockly_editor.js"));
        const dark = [vscode.ColorThemeKind.Dark, vscode.ColorThemeKind.HighContrast]
            .includes(vscode.window.activeColorTheme.kind);
        // JSON and JS inside <script>: keep "</script" out of them
        const data = JSON.stringify({ blocks: res.blocks, toolbox: res.toolbox, media: res.media, dark })
            .replace(/</g, "\\u003c");
        const blockly = res.blockly.replace(/<\/script/gi, "<\\/script");
        const csp = [`default-src 'none'`, `style-src 'unsafe-inline' ${webview.cspSource}`,
                     `img-src ${server} data: ${webview.cspSource}`, `media-src ${server}`, `connect-src ${server}`,
                     `script-src 'nonce-${nonce}' ${webview.cspSource}`];
        return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp.join("; ")}">
<style>html, body { height: 100%; margin: 0; padding: 0; overflow: hidden } #blocklyDiv { position: absolute; inset: 0 }
.pyri-breakpoint > .blocklyPath { stroke: #e51400 !important; stroke-width: 4px !important; stroke-dasharray: 6 3 }</style>
</head><body><div id="blocklyDiv"></div>
<script type="application/json" id="pyri-blockly-data">${data}</script>
<script nonce="${nonce}">${blockly}</script>
<script nonce="${nonce}" src="${script}"></script>
</body></html>`;
    }
}

module.exports = { BlocklyEditorProvider, VIEW_TYPE };
