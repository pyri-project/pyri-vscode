// The PyRI debugger: a Debug Adapter Protocol adapter, run inline in the extension host (debug type "pyri"), for the
// sandbox's debug object (tech.pyri.sandbox.PyriSandboxDebug, through the runtime's bridge.debug_* functions).
//
// It attaches to the sandbox rather than launching anything, so runs started anywhere (an editor, the WebUI, the
// program master, Claude Code) stop at its breakpoints. There is one thread, "sandbox": the procedure run. Its stack
// is the sandbox's execution state (bridge.watch_execution_state): procedures (pyri:/procedures/<name>.py, or
// .blockly with line 0 for Blockly procedures) and stored user modules (pyri:/user_modules/<name>.py).
//
// Breakpoints apply only while a session is attached: they go to the sandbox under this session's client id, which
// is cleared on detach, and expire 30 s after the last keepalive if VS Code goes away. Pausing never holds robot
// motion: a move in progress runs to completion.
const vscode = require("vscode");
const crypto = require("node:crypto");

const DEBUG_TYPE = "pyri";
const THREAD_ID = 1;
const KEEPALIVE_MS = 10000;
const EXCEPTION_FILTERS = [
    { filter: "uncaught", label: "Uncaught Exceptions", default: true,
      description: "Pause where an exception ends the procedure, before the run reports the error" },
    { filter: "raised", label: "Raised Exceptions", default: false,
      description: "Pause where procedure or user module code raises an exception, even if it is caught" },
];
// Sandbox pause reasons -> DAP stopped reasons
const STOP_REASONS = { pause: "pause", step: "step", breakpoint: "breakpoint", exception: "exception", entry: "entry" };
// Pause reasons the debugger causes: the session resumes them on detach (pauses from the WebUI's Step stay)
const DEBUGGER_REASONS = new Set(["breakpoint", "exception"]);
// pyri: folders <-> the sandbox's source types
const SOURCE_TYPES = { procedures: "procedure", user_modules: "user_module" };

/** The last line of a runtime (Python) error, for an error response */
function errorText(e) {
    const lines = String(e?.message ?? e).trim().split("\n");
    return lines[lines.length - 1];
}

class PyriDebugSession {
    /** ext: the PyriExtension; parseUri: parsePyriUri; manager: the PyriDebugManager */
    constructor(ext, parseUri, manager) {
        this.ext = ext;
        this.parseUri = parseUri;
        this.manager = manager;
        this.clientId = `vscode-${crypto.randomUUID()}`;
        this.emitter = new vscode.EventEmitter();
        this.onDidSendMessage = this.emitter.event;
        this.seq = 1;
        this.attached = false;
        this.configured = false;
        this.stoppedPauseId = 0; // The pause the last stopped event was for
        this.paused = false;
        this.handles = new Map(); // variablesReference -> {pauseId, frameIndex, path}
        this.nextHandle = 1;
        this.sources = new Set(); // "source_type\0source_name" with breakpoints set by this session
        this.keepalive = null;
    }

    // --- DAP plumbing

    _send(m) {
        this.emitter.fire({ seq: this.seq++, ...m });
    }

    _event(event, body) {
        this._send({ type: "event", event, body });
    }

    _respond(req, body, error) {
        this._send({ type: "response", request_seq: req.seq, command: req.command, success: !error,
                     ...(error ? { message: error } : {}), body: body ?? {} });
    }

    handleMessage(m) {
        if (m.type !== "request") return;
        const handler = this[`_on_${m.command}`];
        if (!handler) {
            this._respond(m, undefined, `PyRI debugger: ${m.command} is not supported`);
            return;
        }
        Promise.resolve().then(() => handler.call(this, m.arguments ?? {}, m))
            .then((body) => { if (body !== undefined) this._respond(m, body); })
            .catch((e) => this._respond(m, undefined, errorText(e)));
    }

    dispose() {
        this._detach();
        this.emitter.dispose();
    }

    // --- Requests

    _on_initialize() {
        setTimeout(() => this._event("initialized"), 0);
        return {
            supportsConfigurationDoneRequest: true,
            exceptionBreakpointFilters: EXCEPTION_FILTERS,
            supportsTerminateRequest: true,
            supportTerminateDebuggee: false,
        };
    }

    async _on_attach() {
        await this.ext.ready;
        this.attached = true;
        this.manager.attach(this);
        await this.ext.call("debug_keepalive", this.clientId);
        this.keepalive = setInterval(() => {
            this.ext.call("debug_keepalive", this.clientId)
                .catch(e => this.ext.log.warn(`PyRI debugger keepalive: ${errorText(e)}`));
        }, KEEPALIVE_MS);
        // Blockly breakpoints are kept by the Blockly editors (VS Code keeps the text breakpoints)
        for (const [uri, ids] of Object.entries(this.manager.blocklyBreakpoints())) {
            await this.setBlocklyBreakpoints(vscode.Uri.parse(uri), ids);
        }
        return {};
    }

    async _on_configurationDone() {
        this.configured = true;
        this.onExecutionState(this.manager.state());
        return {};
    }

    async _on_setBreakpoints(args) {
        const requested = args.breakpoints ?? (args.lines ?? []).map(line => ({ line }));
        const src = this._sourceOf(args.source);
        if (!src || src.blockly) {
            return { breakpoints: requested.map(b => ({ verified: false, line: b.line,
                message: "Only pyri: procedures and user modules can have PyRI breakpoints" })) };
        }
        const lines = requested.map(b => b.line);
        const verified = new Set(await this.ext.call("debug_set_breakpoints", this.clientId, src.sourceType,
                                                     src.sourceName, JSON.stringify(lines), "[]"));
        this._noteSource(src.sourceType, src.sourceName, lines.length > 0);
        return { breakpoints: requested.map(b => verified.has(b.line)
            ? { verified: true, line: b.line }
            : { verified: false, line: b.line, message: "No code on this line" }) };
    }

    async _on_setExceptionBreakpoints(args) {
        await this.ext.call("debug_set_exception_filters", this.clientId, JSON.stringify(args.filters ?? []));
        return {};
    }

    _on_threads() {
        return { threads: [{ id: THREAD_ID, name: "sandbox" }] };
    }

    _on_stackTrace(args) {
        const s = this.manager.state();
        if (!s || s.run_state !== "paused") return { stackFrames: [], totalFrames: 0 };
        const frames = [];
        for (let i = s.frames.length - 1; i >= 0; i--) {
            const f = s.frames[i];
            const blockly = f.block_ids.length > 0;
            const folder = f.source_type === "user_module" ? "user_modules" : "procedures";
            const uri = vscode.Uri.from({ scheme: "pyri", path: `/${folder}/${f.source_name}.${blockly ? "blockly" : "py"}` });
            frames.push({
                id: s.pause_id * 1000 + i + 1,
                name: f.source_type === "user_module" ? `${f.source_name}.${f.function_name}`
                    : blockly ? `${f.function_name} (block ${f.block_ids.at(-1)})` : f.function_name,
                source: { name: `${f.source_name}.${blockly ? "blockly" : "py"}`, path: uri.toString() },
                line: blockly ? 0 : f.line_number,
                column: blockly ? 0 : 1,
                ...(blockly ? { presentationHint: "label" } : {}),
            });
        }
        const start = args.startFrame ?? 0;
        const count = args.levels ? args.levels : frames.length;
        return { stackFrames: frames.slice(start, start + count), totalFrames: frames.length };
    }

    async _on_scopes(args) {
        const s = this.manager.state();
        const pauseId = Math.floor(args.frameId / 1000);
        const frameIndex = (args.frameId % 1000) - 1;
        if (!s || s.pause_id !== pauseId) throw new Error("The procedure is no longer paused there");
        const scopes = await this.ext.call("debug_frame_variables", pauseId, frameIndex, "");
        return { scopes: scopes.map(v => ({ name: v.display_name, presentationHint: v.name,
            variablesReference: this._handle(pauseId, frameIndex, v.path), expensive: false })) };
    }

    async _on_variables(args) {
        const h = this.handles.get(args.variablesReference);
        if (!h) return { variables: [] };
        const vars = await this.ext.call("debug_frame_variables", h.pauseId, h.frameIndex, h.path);
        return { variables: vars.map(v => ({
            name: v.display_name || v.name,
            value: v.value,
            type: v.type_name,
            variablesReference: v.expandable ? this._handle(h.pauseId, h.frameIndex, v.path) : 0,
            ...(v.display_name && v.display_name !== v.name ? { evaluateName: v.name } : {}),
        })) };
    }

    async _resume(fn, ...args) {
        const pauseId = this.stoppedPauseId;
        await this.ext.call(fn, ...args);
        // Unless the run already paused again (its stopped event was sent meanwhile)
        if (this.stoppedPauseId === pauseId) this._running();
        return { allThreadsContinued: true };
    }

    _on_continue() { return this._resume("debug_resume"); }
    async _on_next() { await this._resume("debug_step", "over"); return {}; }
    async _on_stepIn() { await this._resume("debug_step", "into"); return {}; }
    async _on_stepOut() { await this._resume("debug_step", "out"); return {}; }

    async _on_pause() {
        await this.ext.call("debug_pause");
        return {};
    }

    async _on_terminate() {
        // Stop the procedure (Stop All), and end the session
        await this.ext.call("stop_all");
        this._event("terminated");
        return {};
    }

    async _on_disconnect() {
        await this._detach();
        return {};
    }

    // --- State

    _handle(pauseId, frameIndex, path) {
        const ref = this.nextHandle++;
        this.handles.set(ref, { pauseId, frameIndex, path });
        return ref;
    }

    _running() {
        if (!this.paused) return;
        this.paused = false;
        this.handles.clear();
    }

    /** {sourceType, sourceName, blockly} of a DAP source in the pyri: file system, or null */
    _sourceOf(source) {
        const p = source?.path;
        if (!p) return null;
        let uri;
        try {
            uri = p.startsWith("pyri:") ? vscode.Uri.parse(p) : null;
        } catch {
            return null;
        }
        const parsed = uri && this.parseUri(uri);
        if (!parsed?.name || !SOURCE_TYPES[parsed.kind]) return null;
        return { sourceType: SOURCE_TYPES[parsed.kind], sourceName: parsed.name,
                 blockly: parsed.procedureKind === "blockly" && parsed.kind === "procedures" && p.endsWith(".blockly") };
    }

    _noteSource(sourceType, sourceName, has) {
        const key = `${sourceType}\0${sourceName}`;
        if (has) this.sources.add(key);
        else this.sources.delete(key);
    }

    /** A Blockly editor's breakpoints (block ids) changed */
    async setBlocklyBreakpoints(uri, ids) {
        const parsed = this.parseUri(uri);
        if (!this.attached || !parsed?.name || parsed.kind !== "procedures") return;
        await this.ext.call("debug_set_breakpoints", this.clientId, "procedure", parsed.name, "[]", JSON.stringify(ids));
        this._noteSource("procedure", parsed.name, ids.length > 0);
    }

    /** Each execution state (bridge.watch_execution_state) */
    onExecutionState(s) {
        if (!this.attached || !this.configured || !s) return;
        if (s.run_state === "paused") {
            if (s.pause_id === this.stoppedPauseId && this.paused) return;
            this.stoppedPauseId = s.pause_id;
            this.paused = true;
            this.handles.clear();
            const exception = s.pause_reason === "exception";
            this._event("stopped", {
                reason: STOP_REASONS[s.pause_reason] ?? "pause",
                threadId: THREAD_ID,
                allThreadsStopped: true,
                description: exception ? `Paused on exception: ${s.error_message}` : `Paused (${s.pause_reason})`,
                ...(exception ? { text: s.error_message } : {}),
            });
        } else if (this.paused) {
            // Resumed by someone else (the WebUI's Continue or Step, or Stop All)
            this.paused = false;
            this.handles.clear();
            this._event("continued", { threadId: THREAD_ID, allThreadsContinued: true });
        }
    }

    async _detach() {
        if (!this.attached) return;
        this.attached = false;
        clearInterval(this.keepalive);
        this.manager.detach(this);
        try {
            await this.ext.call("debug_clear_breakpoints", this.clientId);
            await this.ext.call("debug_set_exception_filters", this.clientId, "[]");
            // Don't leave a run paused at this session's breakpoint; a pause from the WebUI's Step stays
            const s = this.manager.state();
            if (s?.run_state === "paused" && DEBUGGER_REASONS.has(s.pause_reason)) await this.ext.call("debug_resume");
        } catch (e) {
            this.ext.log.warn(`PyRI debugger detach: ${errorText(e)}`);
        }
    }
}

/** The pyri debug type: the adapter factory, the attach command, and the sessions' shared state */
class PyriDebugManager {
    constructor(ext, parseUri) {
        this.ext = ext;
        this.parseUri = parseUri;
        this.sessions = new Set();
        // For the tests: the adapters of the sessions
        this.lastSession = null;
    }

    register(context) {
        context.subscriptions.push(
            vscode.debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, {
                createDebugAdapterDescriptor: () => {
                    const s = this.lastSession = new PyriDebugSession(this.ext, this.parseUri, this);
                    return new vscode.DebugAdapterInlineImplementation(s);
                },
            }),
            vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, {
                // F5 with no launch.json, or an empty configuration: attach
                resolveDebugConfiguration: (folder, config) => (config.type && config.request ? config
                    : { type: DEBUG_TYPE, request: "attach", name: "PyRI: Attach to the sandbox", ...config }),
            }),
            vscode.commands.registerCommand("pyri.attachDebugger", () => vscode.debug.startDebugging(undefined,
                { type: DEBUG_TYPE, request: "attach", name: "PyRI: Attach to the sandbox" })),
        );
    }

    /** The last execution state */
    state() {
        return this.ext.executionHighlighter?.state ?? null;
    }

    get attached() {
        return this.sessions.size > 0;
    }

    attach(s) {
        this.sessions.add(s);
        this.ext.executionHighlighter?.refresh();
    }

    detach(s) {
        this.sessions.delete(s);
        this.ext.executionHighlighter?.refresh();
    }

    onExecutionState(state) {
        for (const s of this.sessions) s.onExecutionState(state);
    }

    /** The Blockly editors' breakpoints: {uri: [block ids]} */
    blocklyBreakpoints() {
        return this.ext.blocklyEditor?.allBreakpoints() ?? {};
    }

    blocklyBreakpointsChanged(uri, ids) {
        for (const s of this.sessions) {
            s.setBlocklyBreakpoints(uri, ids).catch(e => this.ext.log.warn(`PyRI Blockly breakpoints: ${errorText(e)}`));
        }
    }
}

module.exports = { PyriDebugManager, PyriDebugSession, DEBUG_TYPE };
