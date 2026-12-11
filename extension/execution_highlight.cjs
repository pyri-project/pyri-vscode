// The running procedure's position in the pyri: editors: the sandbox's execution state (bridge.watch_execution_state,
// pyri-webui-browser's execution_monitor) as line decorations in procedure and user module text editors, block
// highlights in the Blockly editors, a Problem on the line of an error, and a status bar item while a procedure runs.
const vscode = require("vscode");

// pyri: folders -> the source_type of the sandbox's execution frames
const SOURCE_TYPES = { procedures: "procedure", user_modules: "user_module" };

/** What an editor of one procedure or user module shows (pyri-webui-browser execution_monitor.locations):
 * {kind: null | "running" | "paused" | "error" | "stopped", current: frame, callers: [frames], message} */
function locations(state, sourceType, sourceName) {
    const ret = { kind: null, current: null, callers: [], message: "" };
    if (!state || !["running", "paused", "error", "stopped"].includes(state.run_state)) return ret;
    const mine = (state.frames ?? []).filter(f => f.source_type === sourceType && f.source_name === sourceName);
    if (!mine.length) return ret;
    ret.kind = state.run_state;
    ret.current = mine[mine.length - 1];
    ret.callers = mine.slice(0, -1);
    if (ret.kind === "error") ret.message = state.error_message ?? "";
    return ret;
}

class ExecutionHighlighter {
    /** parseUri(uri): {kind ("procedures", "user_modules", ...), name, procedureKind ("pyri" or "blockly")} or null.
     * blockly: the BlocklyEditorProvider, for its highlight(uri, highlight) */
    constructor(ext, parseUri, blockly) {
        this.ext = ext;
        this.parseUri = parseUri;
        this.blockly = blockly;
        this.state = null;
        // uri -> the line last revealed in it, so an editor scrolls only when the running line changes
        this._revealed = new Map();
        const line = (color, ruler) => vscode.window.createTextEditorDecorationType({
            isWholeLine: true,
            backgroundColor: new vscode.ThemeColor(color),
            overviewRulerColor: new vscode.ThemeColor(ruler),
            overviewRulerLane: vscode.OverviewRulerLane.Full,
        });
        this.types = {
            current: line("editor.stackFrameHighlightBackground", "editorOverviewRuler.warningForeground"),
            caller: line("editor.focusedStackFrameHighlightBackground", "editorOverviewRuler.infoForeground"),
            error: line("diffEditor.removedLineBackground", "editorOverviewRuler.errorForeground"),
            stopped: line("editor.inactiveSelectionBackground", "editorOverviewRuler.infoForeground"),
        };
        this.diagnostics = vscode.languages.createDiagnosticCollection("pyri-execution");
        this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 97);
        this.subs = [
            vscode.window.onDidChangeVisibleTextEditors(() => this._applyEditors(false)),
            // An edit clears the error and stop marks: the line may no longer hold the same code
            vscode.workspace.onDidChangeTextDocument((e) => {
                if (!e.contentChanges.length || !this._source(e.document.uri)) return;
                for (const ed of vscode.window.visibleTextEditors) {
                    if (ed.document === e.document) {
                        ed.setDecorations(this.types.error, []);
                        ed.setDecorations(this.types.stopped, []);
                    }
                }
                this.diagnostics.delete(e.document.uri);
            }),
        ];
    }

    dispose() {
        this.subs.forEach(s => s.dispose());
        Object.values(this.types).forEach(t => t.dispose());
        this.diagnostics.dispose();
        this.status.dispose();
    }

    /** {sourceType, sourceName, blockly} of a pyri: procedure or user module, or null */
    _source(uri) {
        if (uri.scheme !== "pyri") return null;
        const p = this.parseUri(uri);
        if (!p || !p.name || !SOURCE_TYPES[p.kind]) return null;
        return { sourceType: SOURCE_TYPES[p.kind], sourceName: p.name, blockly: p.procedureKind === "blockly" };
    }

    /** A message from bridge.watch_execution_state */
    update(state) {
        const previous = this.state;
        this.state = state;
        if (state.run_state === "running" && previous?.procedure_run_number !== state.procedure_run_number) {
            this._revealed.clear();
        }
        this._applyEditors(true);
        this.applyBlockly();
        this._applyDiagnostics();
        this._applyStatus();
    }

    /** The highlight of one editor's source, for the test hooks: locations() of the current state */
    locationsFor(uri) {
        const src = this._source(uri);
        return src ? locations(this.state, src.sourceType, src.sourceName) : locations(null);
    }

    /** Apply the current state again (a debug session attached or detached) */
    refresh() {
        if (!this.state) return;
        this._applyEditors(false);
        this._applyStatus();
    }

    /** While a PyRI debug session shows a pause, VS Code draws the stack frames in text editors itself */
    _debuggerShowsPause() {
        return this.state?.run_state === "paused" && !!this.ext.debugManager?.attached;
    }

    _applyEditors(reveal) {
        const debuggerShows = this._debuggerShowsPause();
        for (const ed of vscode.window.visibleTextEditors) {
            const src = this._source(ed.document.uri);
            if (!src || src.blockly) continue;
            const loc = debuggerShows ? locations(null) : locations(this.state, src.sourceType, src.sourceName);
            const doc = ed.document;
            const range = (f) => {
                const l = f.line_number - 1;
                return l >= 0 && l < doc.lineCount ? doc.lineAt(l).range : null;
            };
            const ranges = { current: [], caller: [], error: [], stopped: [] };
            if (loc.kind) {
                ranges.caller = loc.callers.map(range).filter(Boolean);
                const r = range(loc.current);
                const kind = loc.kind === "error" ? "error" : loc.kind === "stopped" ? "stopped" : "current";
                if (r) {
                    ranges[kind].push(kind === "current" ? r
                        : { range: r, hoverMessage: kind === "error" ? loc.message : "Stopped here" });
                    const key = doc.uri.toString();
                    if (reveal && loc.kind !== "stopped" && this._revealed.get(key) !== loc.current.line_number) {
                        this._revealed.set(key, loc.current.line_number);
                        const visible = ed.visibleRanges.some(v => v.contains(r));
                        if (!visible) ed.revealRange(r, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
                    }
                }
            }
            for (const [k, t] of Object.entries(this.types)) ed.setDecorations(t, ranges[k]);
        }
    }

    applyBlockly() {
        if (!this.blockly) return;
        for (const key of this.blockly.editors.keys()) {
            const uri = vscode.Uri.parse(key);
            const src = this._source(uri);
            if (!src || !src.blockly) continue;
            const loc = locations(this.state, src.sourceType, src.sourceName);
            const ids = loc.kind ? [...loc.callers, loc.current].map(f => f.block_ids.at(-1)).filter(Boolean) : [];
            const current = loc.kind ? loc.current.block_ids.at(-1) ?? null : null;
            this.blockly.highlight(key, {
                kind: loc.kind, ids, current,
                warning: loc.kind === "error" ? loc.message : loc.kind === "stopped" ? "Stopped here" : null,
            });
        }
    }

    _applyDiagnostics() {
        const s = this.state;
        if (s.run_state === "running") {
            this.diagnostics.clear();
            return;
        }
        if (s.run_state !== "error" || !s.frames?.length) return;
        this.diagnostics.clear();
        // The error on the innermost procedure or user module line (text editors only: Blockly has no lines)
        const f = s.frames[s.frames.length - 1];
        const folder = Object.keys(SOURCE_TYPES).find(k => SOURCE_TYPES[k] === f.source_type);
        if (!folder || f.line_number < 1) return;
        const uri = vscode.Uri.from({ scheme: "pyri", path: `/${folder}/${f.source_name}.py` });
        const line = f.line_number - 1;
        const diag = new vscode.Diagnostic(new vscode.Range(line, 0, line, 1000),
            s.error_message || "Error", vscode.DiagnosticSeverity.Error);
        diag.source = "PyRI run";
        // The calling lines, outermost first
        diag.relatedInformation = s.frames.slice(0, -1).filter(c => SOURCE_TYPES.procedures === c.source_type
            || SOURCE_TYPES.user_modules === c.source_type).map(c => new vscode.DiagnosticRelatedInformation(
            new vscode.Location(vscode.Uri.from({ scheme: "pyri",
                path: `/${c.source_type === "procedure" ? "procedures" : "user_modules"}/${c.source_name}.py` }),
            new vscode.Range(Math.max(c.line_number - 1, 0), 0, Math.max(c.line_number - 1, 0), 1000)),
            `Called from ${c.source_type === "procedure" ? "procedure" : "user module"} ${c.source_name}`));
        this.diagnostics.set(uri, [diag]);
    }

    _applyStatus() {
        const s = this.state;
        if (s.run_state !== "running" && s.run_state !== "paused") {
            this.status.hide();
            return;
        }
        const f = s.frames?.length ? s.frames[s.frames.length - 1] : null;
        // A Blockly frame's line is in the generated Python: show only the procedure
        const where = !f ? s.procedure_name : f.block_ids.length ? f.source_name : `${f.source_name}:${f.line_number}`;
        this.status.text = s.run_state === "paused" ? `$(debug-pause) ${where}: robot motion is not held`
            : `$(sync~spin) ${where}`;
        this.status.tooltip = s.run_state === "paused"
            ? `PyRI: procedure ${s.procedure_name} is paused (${s.pause_reason}). Pausing the code does not hold `
              + "robot motion: a move in progress runs to completion. Use Stop All to halt."
            : `PyRI: procedure ${s.procedure_name} is ${s.run_state}`;
        this.status.command = f ? {
            title: "Show running line",
            command: f.source_type === "user_module" ? "pyri.openUserModule" : "pyri.openProcedure",
            arguments: [f.source_name],
        } : undefined;
        this.status.show();
    }
}

module.exports = { ExecutionHighlighter, locations };
