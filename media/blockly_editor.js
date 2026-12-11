// Webview side of the PyRI Blockly editor (extension/blockly_editor.cjs). Blockly runs here, in the webview, with the
// PyRI block definitions and toolbox from pyri-webui-server (put in the page by the extension as #pyri-blockly-data).
// The VS Code text document holds the procedure's Blockly JSON (Blockly.serialization.workspaces format, as the
// WebUI's pyri_blockly_workspace.js saves it): workspace changes are sent as edits, and document changes from
// outside (undo, revert, another editor) reload the workspace.
(function () {
    const vscode = acquireVsCodeApi();
    const data = JSON.parse(document.getElementById("pyri-blockly-data").textContent);
    const post = (m) => vscode.postMessage(m);
    window.addEventListener("error", (e) => post({ type: "error", message: String(e.message) }));

    Blockly.defineBlocksWithJsonArray(data.blocks.map(b => b.blockly_json));
    const workspace = Blockly.inject(document.getElementById("blocklyDiv"), {
        toolbox: data.toolbox,
        media: data.media,
        zoom: { controls: true, wheel: true, startScale: 1.0, maxScale: 3, minScale: 0.3, scaleSpeed: 1.2 },
        trashcan: true,
        move: { scrollbars: true, drag: true, wheel: false },
        theme: data.dark ? Blockly.Theme.defineTheme("pyri-dark", {
            base: Blockly.Themes.Classic,
            componentStyles: {
                workspaceBackgroundColour: "#1e1e1e", toolboxBackgroundColour: "#252526", toolboxForegroundColour: "#cccccc",
                flyoutBackgroundColour: "#2d2d30", flyoutForegroundColour: "#cccccc", flyoutOpacity: 1,
                scrollbarColour: "#797979", insertionMarkerColour: "#ffffff", insertionMarkerOpacity: 0.3,
            },
        }) : Blockly.Themes.Classic,
    });
    new ResizeObserver(() => Blockly.svgResize(workspace)).observe(document.body);

    const serialize = () => JSON.stringify(Blockly.serialization.workspaces.save(workspace));
    // The document text the workspace matches: no edit is sent while it is unchanged
    let lastText = null;
    let loading = false;

    function load(text) {
        loading = true;
        try {
            Blockly.Events.disable();
            try {
                workspace.clear();
                if (text.trim()) Blockly.serialization.workspaces.load(JSON.parse(text), workspace);
            } finally {
                Blockly.Events.enable();
            }
            // Blockly's own serialization of what was loaded: compare edits against it, so opening doesn't make the
            // document dirty
            lastText = serialize();
            post({ type: "loaded", blocks: workspace.getAllBlocks(false).length });
        } catch (e) {
            post({ type: "loadError", message: String(e.message ?? e) });
        } finally {
            loading = false;
        }
    }

    let timer = null;
    workspace.addChangeListener((e) => {
        if (loading || e.isUiEvent) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
            const text = serialize();
            if (text !== lastText) {
                lastText = text;
                post({ type: "edit", text });
            }
        }, 150);
    });

    // The running procedure's blocks (BlocklyEditorProvider.highlight). The warning of an error or stop stays on its
    // block until the next run or an edit.
    let highlighted = false;
    let warningBlock = null;
    function clearWarning() {
        if (warningBlock) {
            workspace.getBlockById(warningBlock)?.setWarningText(null);
            warningBlock = null;
        }
    }
    function highlight(m) {
        if (m.kind) clearWarning();
        if (highlighted) {
            workspace.highlightBlock(null);
            highlighted = false;
        }
        const ids = (m.ids ?? []).filter(id => workspace.getBlockById(id));
        for (const id of ids) workspace.highlightBlock(id, true);
        highlighted = ids.length > 0;
        if (m.warning && m.current && workspace.getBlockById(m.current)) {
            workspace.getBlockById(m.current).setWarningText(m.warning);
            warningBlock = m.current;
        }
        post({ type: "highlighted", ids, warning: warningBlock ? m.warning : null });
    }
    workspace.addChangeListener((e) => {
        if (!loading && !e.isUiEvent && warningBlock) clearWarning();
    });

    // Breakpoints on statement blocks (the block context menu), marked with a red dashed outline. They apply while
    // a PyRI debug session is attached: the sandbox pauses before the block runs.
    const breakpoints = new Set();
    function applyBreakpoints() {
        for (const b of workspace.getAllBlocks(false)) {
            b.getSvgRoot()?.classList.toggle("pyri-breakpoint", breakpoints.has(b.id));
        }
    }
    function toggleBreakpoint(id) {
        if (breakpoints.has(id)) breakpoints.delete(id);
        else breakpoints.add(id);
        applyBreakpoints();
        post({ type: "breakpoints", ids: [...breakpoints] });
    }
    const registry = Blockly.ContextMenuRegistry.registry;
    if (!registry.getItem("pyri_toggle_breakpoint")) {
        registry.register({
            id: "pyri_toggle_breakpoint",
            scopeType: Blockly.ContextMenuRegistry.ScopeType.BLOCK,
            // Statement blocks (and the procedure's own block, where a run starts): value blocks are part of one
            displayText: (scope) => breakpoints.has(scope.block.id) ? "Remove Breakpoint" : "Add Breakpoint",
            preconditionFn: (scope) => scope.block.outputConnection || scope.block.isInFlyout ? "hidden" : "enabled",
            callback: (scope) => toggleBreakpoint(scope.block.id),
            weight: 200,
        });
    }
    // A loaded or changed workspace may have new blocks
    workspace.addChangeListener((e) => {
        if (e.type === Blockly.Events.BLOCK_CREATE || e.type === Blockly.Events.FINISHED_LOADING) applyBreakpoints();
    });

    window.addEventListener("message", (e) => {
        const m = e.data;
        if (m.type === "load") {
            if (m.text !== lastText) load(m.text);
            applyBreakpoints();
        } else if (m.type === "breakpoints") {
            breakpoints.clear();
            for (const id of m.ids) breakpoints.add(id);
            applyBreakpoints();
        } else if (m.type === "testToggleBreakpoint") {
            toggleBreakpoint(m.id);
        } else if (m.type === "highlight") {
            highlight(m);
        } else if (m.type === "testAddPrint") {
            // Test hook (test/vscode/suite.cjs): add print("<text>") to the procedure, as a user dragging the
            // blocks in would. Goes through the normal change listener.
            const def = workspace.getAllBlocks(false).find(b => b.type === "procedures_defnoreturn");
            const print = workspace.newBlock("text_print");
            const textBlock = workspace.newBlock("text");
            textBlock.setFieldValue(m.text, "TEXT");
            // Rendered workspace: initialize the SVG before connecting
            for (const b of [textBlock, print]) { b.initSvg(); b.render(); }
            print.getInput("TEXT").connection.connect(textBlock.outputConnection);
            def.getInput("STACK").connection.connect(print.previousConnection);
            post({ type: "testDone", blocks: workspace.getAllBlocks(false).length });
        }
    });

    post({ type: "ready" });
})();
