// PyRI image editor: a VS Code custom editor for image files, mainly image globals as pyri:/globals/<name>.png (or
// .jpg), the PNG or JPEG of a com.robotraconteur.image.CompressedImage (the pyri: file system reads and writes them).
// The VS Code counterpart of pyri-vision's image editor dialog, which can't run in the shared runtime: TOAST UI Image
// Editor draws on a canvas, and jsdom has none. Here it runs in the webview, with its scripts, styles and icons from
// pyri-webui-server (installed there by pyri-vision's webui_resources.json).
//
// The document is binary: the webview holds the image and its undo history. Each edit marks the document dirty; Save
// asks the webview for the image (toDataURL) and writes it to the file, Save As writes it to another file (a local
// PNG or JPEG), Revert reloads it, and hot exit keeps a backup.
const vscode = require("vscode");
const path = require("node:path");
const crypto = require("node:crypto");

const VIEW_TYPE = "pyri.imageEditor";

// The files of tui-image-editor and tui-color-picker on the server, and the icon sprites the editor's themes use
const DEPS = {
    colorPickerJs: "deps/tui-color-picker/dist/tui-color-picker.min.js",
    colorPickerCss: "deps/tui-color-picker/dist/tui-color-picker.min.css",
    editorJs: "deps/tui-image-editor/dist/tui-image-editor.min.js",
    editorCss: "deps/tui-image-editor/dist/tui-image-editor.min.css",
};
const ICON_SPRITES = ["icon-a", "icon-b", "icon-c", "icon-d"];
// Icons that tui-image-editor 3.15.3 uses but its sprites don't have (its build named them after these source
// files): made from the sources (pyri-vision installs them too)
const MISSING_ICONS = { "ic-zoom-in": "ic-zoom-zoom-in", "ic-zoom-out": "ic-zoom-zoom-out", "ic-hand": "ic-zoom-hand" };

/** "jpeg" for a .jpg or .jpeg file, else "png" */
const formatOf = (uri) => /\.jpe?g$/i.test(uri.path) ? "jpeg" : "png";

class ImageDocument {
    constructor(uri, backupUri) {
        this.uri = uri;
        // Hot exit: the backup to open instead of the file
        this.backupUri = backupUri;
        this.dirty = false;
        // The file's mtime when it was loaded or saved: a change notification with another mtime reloads it
        this.mtime = null;
        this.panel = null;
    }

    dispose() {}
}

class ImageEditorProvider {
    constructor(ext, repo) {
        this.ext = ext;
        this.media = vscode.Uri.file(path.join(repo, "media"));
        this._resources = null;
        this._changed = new vscode.EventEmitter();
        this.onDidChangeCustomDocument = this._changed.event;
        this.editors = new Map(); // document uri -> {document, panel, state}
        this._requests = new Map(); // request id -> {resolve, reject}
        this._nextRequest = 1;
    }

    /** The editor's scripts, styles and icon sprites, from pyri-webui-server (fetched once) */
    resources() {
        if (!this._resources) {
            this._resources = (async () => {
                await this.ext.ready;
                const server = this.ext.rt.serverUrl;
                const get = async (p) => {
                    const r = await fetch(new URL(p, server), { cache: "no-store" });
                    if (!r.ok) {
                        throw new Error(`Could not get ${p} from the PyRI server (HTTP ${r.status}): the image editor ` +
                                        "needs pyri-vision 0.5 or newer, with its WebUI resources installed");
                    }
                    return r.text();
                };
                const files = await Promise.all(Object.values(DEPS).map(get));
                const out = Object.fromEntries(Object.keys(DEPS).map((k, i) => [k, files[i]]));
                out.sprites = await Promise.all(ICON_SPRITES.map(n => get(`deps/tui-image-editor/dist/svg/${n}.svg`)));
                const symbols = await Promise.all(ICON_SPRITES.flatMap(sprite => Object.entries(MISSING_ICONS).map(
                    async ([name, source]) => {
                        try {
                            const m = (await get(`deps/tui-image-editor/src/svg/${sprite}/${source}.svg`))
                                .match(/<svg[^>]*viewBox="([^"]*)"[^>]*>([\s\S]*)<\/svg>/);
                            return m ? `<symbol id="${sprite}-${name}" viewBox="${m[1]}">${m[2]}</symbol>` : "";
                        } catch {
                            // An older pyri-vision install, without the sources: no zoom icons
                            return "";
                        }
                    })));
                out.sprites.push(`<svg xmlns="http://www.w3.org/2000/svg">${symbols.join("")}</svg>`);
                return out;
            })();
            this._resources.catch(() => { this._resources = null; });
        }
        return this._resources;
    }

    async openCustomDocument(uri, openContext) {
        return new ImageDocument(uri, openContext.backupId ? vscode.Uri.parse(openContext.backupId) : null);
    }

    async resolveCustomEditor(document, panel) {
        const state = { loaded: null, errors: [], testResolve: null };
        const key = document.uri.toString();
        this.editors.set(key, { document, panel, state });
        document.panel = panel;
        panel.webview.options = { enableScripts: true, localResourceRoots: [this.media] };
        try {
            panel.webview.html = this._html(panel.webview, await this.resources());
        } catch (e) {
            panel.webview.html = `<p>PyRI image editor: ${String(e.message).replace(/</g, "&lt;")}</p>`;
            throw e;
        }

        const subs = [
            panel.webview.onDidReceiveMessage(async (m) => {
                if (m.type === "ready") {
                    await this._load(document).catch(e => this._loadFailed(document, e));
                } else if (m.type === "changed") {
                    if (!document.dirty) {
                        document.dirty = true;
                        this._changed.fire({ document });
                    }
                } else if (m.type === "loaded") {
                    state.loaded = m;
                } else if (m.type === "exported") {
                    const r = this._requests.get(m.id);
                    this._requests.delete(m.id);
                    if (m.error) r?.reject(new Error(m.error));
                    else r?.resolve(m);
                } else if (m.type === "loadError" || m.type === "error") {
                    state.errors.push(m);
                    this.ext.log.error(`Image editor ${document.uri.path}: ${m.message}`);
                    if (m.type === "loadError") {
                        vscode.window.showErrorMessage(`PyRI: could not open ${document.uri.path} in the image editor: ${m.message}`);
                    }
                } else if (m.type === "testDone") {
                    state.testResolve?.(m);
                }
            }),
        ];
        // A change made elsewhere (the WebUI, a program, another window): reload, unless there are unsaved edits
        if (document.uri.scheme === "pyri") {
            subs.push(this.ext.fs.onDidChangeFile(async (events) => {
                if (document.dirty || !events.some(e => e.uri.toString() === key)) return;
                try {
                    const { mtime } = await vscode.workspace.fs.stat(document.uri);
                    if (mtime !== document.mtime) await this._load(document);
                } catch (e) {
                    this.ext.log.warn(`Image editor ${document.uri.path}: reloading failed: ${e.message}`);
                }
            }));
        }
        panel.onDidDispose(() => {
            subs.forEach(s => s.dispose());
            this.editors.delete(key);
            document.panel = null;
        });
        // For the tests (test/vscode/suite.cjs): run a test operation in the webview
        state.test = (op, args = {}) => new Promise((resolve) => {
            state.testResolve = resolve;
            panel.webview.postMessage({ type: "test", op, ...args });
        });
    }

    _loadFailed(document, e) {
        this.ext.log.error(`Image editor ${document.uri.path}: ${e.message}`);
        vscode.window.showErrorMessage(`PyRI: could not open ${document.uri.path}: ${e.message}`);
    }

    /** Show the file (or the hot exit backup) in the document's webview */
    async _load(document) {
        const from = document.backupUri ?? document.uri;
        const bytes = await vscode.workspace.fs.readFile(from);
        if (document.backupUri) {
            // Restored from a backup: unsaved
            document.backupUri = null;
            document.dirty = true;
            this._changed.fire({ document });
        } else {
            document.mtime = (await vscode.workspace.fs.stat(document.uri)).mtime;
        }
        const head = Buffer.from(bytes.subarray(0, 3));
        const mime = head[0] === 0xff && head[1] === 0xd8 ? "image/jpeg" : "image/png";
        await document.panel?.webview.postMessage({
            type: "load",
            dataUrl: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`,
            name: path.posix.basename(document.uri.path),
        });
    }

    /** The edited image as a file of format ("png" or "jpeg"): {bytes, width, height} */
    _export(document, format) {
        if (!document.panel) return Promise.reject(new Error("The image editor is closed"));
        const id = this._nextRequest++;
        return new Promise((resolve, reject) => {
            this._requests.set(id, { resolve, reject });
            document.panel.webview.postMessage({ type: "export", id, format });
            setTimeout(() => {
                if (this._requests.delete(id)) reject(new Error("The image editor did not answer"));
            }, 30000);
        }).then((m) => {
            const b64 = String(m.dataUrl).split(",", 2)[1] ?? "";
            return { bytes: Buffer.from(b64, "base64"), width: m.width, height: m.height };
        });
    }

    async saveCustomDocument(document) {
        const { bytes } = await this._export(document, formatOf(document.uri));
        await vscode.workspace.fs.writeFile(document.uri, bytes);
        document.mtime = (await vscode.workspace.fs.stat(document.uri)).mtime;
        document.dirty = false;
        document.panel?.webview.postMessage({ type: "saved" });
    }

    async saveCustomDocumentAs(document, destination) {
        const { bytes } = await this._export(document, formatOf(destination));
        await vscode.workspace.fs.writeFile(destination, bytes);
    }

    async revertCustomDocument(document) {
        document.dirty = false;
        document.backupUri = null;
        await this._load(document);
    }

    async backupCustomDocument(document, context) {
        const { bytes } = await this._export(document, formatOf(document.uri));
        await vscode.workspace.fs.writeFile(context.destination, bytes);
        return {
            id: context.destination.toString(),
            delete: async () => {
                try {
                    await vscode.workspace.fs.delete(context.destination);
                } catch {
                    // Already gone
                }
            },
        };
    }

    _html(webview, res) {
        const nonce = crypto.randomBytes(16).toString("base64");
        const script = webview.asWebviewUri(vscode.Uri.joinPath(this.media, "image_editor.js"));
        const dark = [vscode.ColorThemeKind.Dark, vscode.ColorThemeKind.HighContrast]
            .includes(vscode.window.activeColorTheme.kind);
        const data = JSON.stringify({ dark }).replace(/</g, "\\u003c");
        const js = (s) => s.replace(/<\/script/gi, "<\\/script");
        const css = (s) => s.replace(/<\/style/gi, "<\\/style");
        // The icon sprites, in the page: the editor's <use> references to them are rewritten to point here
        // (media/image_editor.js). An external sprite can't be used from a webview (another origin)
        const sprites = res.sprites.map(s => s.replace(/<\?xml[^>]*\?>/, "").replace(/<!DOCTYPE[^>]*>/i, "")
            .replace(/<svg /, '<svg style="display:none" aria-hidden="true" ')).join("\n");
        const csp = [`default-src 'none'`, `style-src 'unsafe-inline' ${webview.cspSource}`,
                     `img-src data: blob: ${webview.cspSource}`, `script-src 'nonce-${nonce}' ${webview.cspSource}`];
        return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp.join("; ")}">
<style>${css(res.colorPickerCss)}</style>
<style>${css(res.editorCss)}</style>
<style>
html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; background: ${dark ? "#1e1e1e" : "#ffffff"} }
#pyri-image-editor { position: absolute; inset: 0 }
.tui-image-editor-header-logo, .tui-image-editor-header-buttons { display: none !important }
.tui-image-editor-container { font-family: var(--vscode-font-family, sans-serif) }
</style>
</head><body>${sprites}<div id="pyri-image-editor"></div>
<script type="application/json" id="pyri-image-data">${data}</script>
<script nonce="${nonce}">window.tui = { usageStatistics: false };</script>
<script nonce="${nonce}">${js(res.colorPickerJs)}</script>
<script nonce="${nonce}">${js(res.editorJs)}</script>
<script nonce="${nonce}" src="${script}"></script>
</body></html>`;
    }
}

module.exports = { ImageEditorProvider, VIEW_TYPE };
