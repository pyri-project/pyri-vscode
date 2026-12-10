// Webview side of the PyRI image editor (extension/image_editor.cjs): TOAST UI Image Editor, with its scripts, styles
// and icon sprites put in the page by the extension. The extension sends the image to show ("load") and asks for the
// edited image ("export"); every edit is reported ("changed"), which marks the VS Code document dirty.
(function () {
    const vscode = acquireVsCodeApi();
    const data = JSON.parse(document.getElementById("pyri-image-data").textContent);
    const post = (m) => vscode.postMessage(m);
    window.addEventListener("error", (e) => post({ type: "error", message: String(e.message) }));
    window.addEventListener("unhandledrejection", (e) => post({ type: "error", message: String(e.reason?.message ?? e.reason) }));

    // The editor's icons are <use> references to "<path>#<sprite>-ic-<name>". The sprites are in this page, so the
    // references are rewritten to "#<sprite>-ic-<name>" as the editor adds them
    const ICONS = "pyri-icons";
    const XLINK = "http://www.w3.org/1999/xlink";
    function fixIcons(root) {
        for (const use of root.querySelectorAll ? root.querySelectorAll("use") : []) {
            const href = use.getAttribute("xlink:href") ?? use.getAttribute("href") ?? "";
            if (!href.startsWith(ICONS)) continue;
            const id = href.slice(href.indexOf("#"));
            use.setAttributeNS(XLINK, "xlink:href", id);
            use.setAttribute("href", id);
        }
    }
    new MutationObserver((mutations) => {
        for (const m of mutations) {
            for (const n of m.addedNodes) if (n.nodeType === 1) fixIcons(n);
            if (m.type === "attributes" && m.target.nodeName === "use") fixIcons(m.target.parentNode);
        }
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["href", "xlink:href"] });

    const icon = (sprite) => ({ path: `${ICONS}/${sprite}.svg`, name: sprite });
    const icons = (menu, submenu) => {
        const t = {};
        for (const [key, sprite] of Object.entries(menu)) Object.assign(t, { [`menu.${key}.path`]: icon(sprite).path, [`menu.${key}.name`]: sprite });
        for (const [key, sprite] of Object.entries(submenu)) Object.assign(t, { [`submenu.${key}.path`]: icon(sprite).path, [`submenu.${key}.name`]: sprite });
        return t;
    };
    const common = {
        "common.bi.image": "", "common.bisize.width": "0px", "common.bisize.height": "0px",
        "common.backgroundImage": "none", "common.border": "0px",
        "header.backgroundImage": "none", "header.backgroundColor": "transparent", "header.border": "0px",
    };
    // TOAST UI's dark theme (its default) and white theme, by VS Code's color theme
    const theme = data.dark ? {
        ...common, "common.backgroundColor": "#1e1e1e",
        ...icons({ normalIcon: "icon-d", activeIcon: "icon-b", disabledIcon: "icon-a", hoverIcon: "icon-c" },
                 { normalIcon: "icon-d", activeIcon: "icon-c" }),
    } : {
        ...common, "common.backgroundColor": "#ffffff",
        ...icons({ normalIcon: "icon-d", activeIcon: "icon-b", disabledIcon: "icon-a", hoverIcon: "icon-c" },
                 { normalIcon: "icon-d", activeIcon: "icon-b" }),
        "submenu.backgroundColor": "transparent", "submenu.partition.color": "#e5e5e5",
        "submenu.normalLabel.color": "#858585", "submenu.normalLabel.fontWeight": "normal",
        "submenu.activeLabel.color": "#000", "submenu.activeLabel.fontWeight": "normal",
        "checkbox.border": "1px solid #ccc", "checkbox.backgroundColor": "#fff",
        "range.pointer.color": "#333", "range.bar.color": "#ccc", "range.subbar.color": "#606060",
        "range.disabledPointer.color": "#d3d3d3", "range.disabledBar.color": "rgba(85, 85, 85, 0.06)",
        "range.disabledSubbar.color": "rgba(51, 51, 51, 0.2)", "range.value.color": "#000",
        "range.value.fontWeight": "normal", "range.value.fontSize": "11px", "range.value.border": "0",
        "range.value.backgroundColor": "#f5f5f5", "range.title.color": "#000", "range.title.fontWeight": "lighter",
        "colorpicker.button.border": "0px", "colorpicker.title.color": "#000",
    };

    const host = document.getElementById("pyri-image-editor");
    const uiSize = () => ({ width: `${Math.max(window.innerWidth, 400)}px`, height: `${Math.max(window.innerHeight, 400)}px` });
    let editor = null;
    let menuEvents = false;
    // While an image loads, its undo stack changes aren't edits
    let loading = false;

    function create() {
        editor = new tui.ImageEditor(host, {
            includeUI: {
                theme,
                menu: ["resize", "crop", "flip", "rotate", "draw", "shape", "icon", "text", "mask", "filter"],
                menuBarPosition: "bottom",
                uiSize: uiSize(),
            },
            cssMaxWidth: Math.max(window.innerWidth - 80, 200),
            cssMaxHeight: Math.max(window.innerHeight - 240, 200),
            usageStatistics: false,
            selectionStyle: { cornerSize: 16, rotatingPointOffset: 40 },
        });
        fixIcons(document.body);
        editor.on("undoStackChanged", () => { if (!loading) post({ type: "changed" }); });
        // For the tests and scripts, as in the WebUI's dialog
        host.pyriImageEditor = editor;
    }

    /** The size of the image saved: the canvas (getCanvasSize is the image object's, which a rotation doesn't change) */
    function canvasSize() {
        try {
            const c = editor._graphics.getCanvas();
            return { width: c.width, height: c.height };
        } catch {
            return editor.getCanvasSize();
        }
    }

    async function load(m) {
        if (!editor) create();
        loading = true;
        try {
            const r = await editor.loadImageFromURL(m.dataUrl, m.name || "image");
            editor.ui.resizeEditor({ imageSize: { oldWidth: r.oldWidth, oldHeight: r.oldHeight,
                                                  newWidth: r.newWidth, newHeight: r.newHeight } });
            if (!menuEvents) {
                editor.ui.activeMenuEvent();
                menuEvents = true;
            }
            editor.clearUndoStack();
            editor.clearRedoStack?.();
            post({ type: "loaded", ...canvasSize() });
        } catch (e) {
            post({ type: "loadError", message: String(e?.message ?? e) });
        } finally {
            loading = false;
        }
    }

    function exportImage(m) {
        try {
            // Leave the current tool (an unapplied crop box, ...) and the zoom, which would otherwise be saved
            for (const f of ["stopDrawingMode", "discardSelection", "resetZoom"]) {
                try { editor[f]?.(); } catch { /* not in this state */ }
            }
            const options = { format: m.format === "jpeg" ? "jpeg" : "png" };
            if (options.format === "jpeg") options.quality = 0.95;
            post({ type: "exported", id: m.id, dataUrl: editor.toDataURL(options), ...canvasSize() });
        } catch (e) {
            post({ type: "exported", id: m.id, error: String(e?.message ?? e) });
        }
    }

    let resizeTimer = null;
    window.addEventListener("resize", () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
            if (editor) {
                editor.ui.resizeEditor({ uiSize: uiSize() });
            }
        }, 100);
    });

    window.addEventListener("message", async (e) => {
        const m = e.data;
        if (m.type === "load") {
            await load(m);
        } else if (m.type === "export") {
            exportImage(m);
        } else if (m.type === "test") {
            // Test hooks (test/vscode/suite.cjs)
            if (m.op === "rotate") await editor.rotate(m.angle);
            else if (m.op === "flipX") await editor.flipX();
            const hrefs = [...document.querySelectorAll(".tui-image-editor-container use")]
                .map(u => u.getAttribute("xlink:href") ?? u.getAttribute("href") ?? "");
            const unresolved = hrefs.filter(h => !h.startsWith("#") || document.getElementById(h.slice(1)) === null);
            post({ type: "testDone", ...canvasSize(),
                   menus: document.querySelectorAll(".tui-image-editor-menu > .tui-image-editor-item").length,
                   icons: hrefs.length, unresolvedIcons: [...new Set(unresolved)] });
        }
    });

    post({ type: "ready" });
})();
