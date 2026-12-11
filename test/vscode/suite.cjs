// Steps 5-7: the extension in a real VS Code against the stack. Runs in the extension host.
const vscode = require("vscode");
const assert = require("node:assert/strict");
const { execSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const out = process.env.PYRI_TEST_OUT ?? "/out";
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms, what) {
    const end = Date.now() + ms;
    for (;;) {
        try { const v = await fn(); if (v) return v; } catch (e) { if (Date.now() > end) throw e; }
        if (Date.now() > end) throw new Error(`Timed out: ${what}`);
        await sleep(250);
    }
}
function screenshot(name) {
    try { execSync(`import -window root ${out}/${name}.png`); console.log(`screenshot ${name}.png`); }
    catch (e) { console.log(`screenshot ${name} failed: ${e.message}`); }
}

const results = [];
async function check(name, fn) {
    const t0 = Date.now();
    try {
        await fn();
        results.push(`ok   ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    } catch (e) {
        results.push(`FAIL ${name}: ${e.stack ?? e}`);
    }
    console.log(results.at(-1));
}

async function run() {
    const api = await vscode.extensions.getExtension("pyri-project.pyri-vscode").activate();
    const { ext } = api;
    const output = [];
    let runtimeError = null;
    await check("runtime starts", async () => {
        await api.ready();
        ext.rt.on("output", (lines) => output.push(...lines.map(l => l[0])));
        ext.rt.on("loadError", (e) => { runtimeError = e; });
    });
    if (!ext.loaded) { console.log(results.join("\n")); throw new Error("The runtime did not start"); }

    // The stack keeps its state between runs: put back what podman/stack.py created, and remove leftovers
    await ext.call("set_procedure", "hello_vscode", "def hello_vscode():\n    print(\"Hello from PyRI\")\n");
    await ext.call("set_global", "greeting", JSON.stringify("hello"));
    for (const p of await ext.call("list_procedures")) {
        if (p.name.startsWith("vscode_")) await ext.call("delete_procedure", p.name);
    }
    for (const m of await ext.call("list_user_modules")) {
        if (m.name.startsWith("vscode_")) await ext.call("delete_user_module", m.name);
    }
    await ext.globalsTree.refresh();

    await vscode.commands.executeCommand("workbench.view.extension.pyri");

    await check("Procedures tree", async () => {
        const items = await until(async () => { await ext.proceduresTree.refresh(); const d = await ext.proceduresTree.getChildren();
                                                return d.some(p => p.name === "hello_vscode") && d; }, 20000, "hello_vscode");
        const item = ext.proceduresTree.getTreeItem(items.find(p => p.name === "hello_vscode"));
        assert.equal(item.description, "PyRI");
        assert.equal(item.contextValue, "pyriProcedure.pyri");
    });
    await check("Globals tree", async () => {
        const g = (await ext.globalsTree.getChildren()).find(x => x.name === "greeting");
        assert.equal(g?.value, "hello");
        assert.match(ext.globalsTree.getTreeItem(g).description, /"hello".*string/);
    });
    await check("Globals tree bundles and Show quiet", async () => {
        const top = await ext.globalsTree.getChildren();
        const bundle = top.find(x => x.type === "bundle" && x.name === "vscode_capture");
        assert.ok(bundle, JSON.stringify(top.map(x => x.name)));
        const item = ext.globalsTree.getTreeItem(bundle);
        assert.equal(item.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
        assert.match(item.description, /2 members/);
        assert.deepEqual((await ext.globalsTree.getChildren(bundle)).map(x => x.name),
                         ["vscode_capture", "vscode_capture_state"]);
        assert.ok(!top.some(x => x.name === "vscode_capture_state"));
        await vscode.commands.executeCommand("pyri.toggleShowQuiet");
        assert.ok((await ext.globalsTree.getChildren()).some(x => x.name === "vscode_capture_state"));
        await vscode.commands.executeCommand("pyri.toggleShowQuiet");
        assert.ok(!(await ext.globalsTree.getChildren()).some(x => x.name === "vscode_capture_state"));
    });
    await check("Devices tree", async () => {
        const robot = await until(async () => { await ext.devicesTree.refresh(); return (await ext.devicesTree.getChildren()).find(d => d.name === "robot" && d.status === "ready"); },
                                  20000, "robot ready");
        assert.match(ext.devicesTree.getTreeItem(robot).description, /ur5e_robot/);
    });
    await check("Panels tree", async () => {
        const ids = (await ext.panelsTree.getChildren()).map(p => p.panel_id);
        for (const id of ["welcome", "jog", "program_main_main", "devices"]) assert.ok(ids.includes(id), ids.join(","));
    });
    await check("no panel tabs opened at startup", async () => {
        assert.deepEqual([...ext.panels.keys()], []);
    });

    // Open from the tree item's command, which goes through the WebUI's open path and the VS Code host
    let editor;
    await check("open procedure in a text editor (VS Code host)", async () => {
        await vscode.commands.executeCommand("pyri.openProcedure", { name: "hello_vscode" });
        editor = await until(() => vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === api.procedureUri("hello_vscode").toString()),
                             10000, "editor for pyri:/procedures/hello_vscode.py");
        assert.equal(editor.document.languageId, "python");
        assert.match(editor.document.getText(), /Hello from PyRI/);
    });
    await sleep(1000);
    screenshot("01_sidebar_and_editor");

    await check("edit, save, reopen (pyri: file system)", async () => {
        await editor.edit(b => b.insert(new vscode.Position(editor.document.lineCount, 0), "    print(\"Edited in VS Code\")\n"));
        assert.ok(await editor.document.save(), "save failed");
        const stored = await ext.call("get_procedure", "hello_vscode");
        assert.match(stored, /Edited in VS Code/);
        await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
        const doc = await vscode.workspace.openTextDocument(api.procedureUri("hello_vscode"));
        assert.match(doc.getText(), /Edited in VS Code/);
        editor = await vscode.window.showTextDocument(doc);
    });
    await check("run procedure (editor title command) with output in the Output channel", async () => {
        const res = await vscode.commands.executeCommand("pyri.runProcedure", api.procedureUri("hello_vscode"));
        assert.ok(res?.ok, JSON.stringify(res));
        assert.deepEqual(res.printed, ["Hello from PyRI", "Edited in VS Code"]);
        // The Output panel subscribes a few seconds after load: run again until the output arrives
        await until(async () => {
            if (output.includes("Edited in VS Code")) return true;
            await vscode.commands.executeCommand("pyri.runProcedure", "hello_vscode");
            return false;
        }, 30000, "procedure output");
    });
    await check("execution highlight: the running line, the status bar, and an error's line and Problem", async () => {
        const hl = ext.executionHighlighter;
        assert.ok(hl, "no execution highlighter");
        await ext.call("new_procedure", "vscode_exec", "pyri");
        await ext.call("set_procedure", "vscode_exec",
            "def vscode_exec():\n    print(\"start\")\n    time_wait(4)\n    print(\"end\")\n");
        const uri = api.procedureUri("vscode_exec");
        const ed = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false });
        const running = vscode.commands.executeCommand("pyri.runProcedure", uri);
        const loc = await until(() => { const l = hl.locationsFor(ed.document.uri);
                                        return l.kind === "running" && l.current.line_number === 3 && l; },
                                10000, "line 3 highlighted while running");
        assert.equal(loc.current.function_name, "vscode_exec");
        assert.match(hl.status.text, /vscode_exec:3/);
        await sleep(500);
        screenshot("09_execution_highlight");
        const res = await running;
        assert.ok(res?.ok, JSON.stringify(res));
        await until(() => hl.locationsFor(ed.document.uri).kind === null, 10000, "highlight cleared after the run");

        await ext.call("new_procedure", "vscode_exec_err", "pyri");
        await ext.call("set_procedure", "vscode_exec_err",
            "def vscode_exec_err():\n    x = 1\n    raise ValueError(\"boom\")\n");
        const errUri = api.procedureUri("vscode_exec_err");
        const errEd = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(errUri),
                                                           { preview: false });
        await vscode.commands.executeCommand("pyri.runProcedure", errUri);
        const errLoc = await until(() => { const l = hl.locationsFor(errEd.document.uri); return l.kind === "error" && l; },
                                   10000, "error highlighted");
        assert.equal(errLoc.current.line_number, 3);
        assert.match(errLoc.message, /boom/);
        const diags = await until(() => hl.diagnostics.get(errUri)?.length && hl.diagnostics.get(errUri), 5000,
                                  "the error's Problem");
        assert.equal(diags[0].range.start.line, 2);
        assert.match(diags[0].message, /boom/);
        // An edit clears the Problem
        await errEd.edit(b => b.insert(new vscode.Position(3, 0), "\n"));
        assert.ok(!hl.diagnostics.get(errUri)?.length, "the Problem stays after an edit");
        await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
        await vscode.window.showTextDocument(ed.document);
        await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
        await ext.call("delete_procedure", "vscode_exec");
        await ext.call("delete_procedure", "vscode_exec_err");
        // The next checks use the hello_vscode editor
        editor = await vscode.window.showTextDocument(editor.document);
    });
    await check("sandbox function completion and hover", async () => {
        await until(() => ext.sandboxFunctions?.size > 0, 10000, "sandbox functions");
        await editor.edit(b => b.insert(new vscode.Position(editor.document.lineCount, 0), "    robot_movej(\n    robot_mo"));
        const pos = new vscode.Position(editor.document.lineCount - 1, 12);
        const hoverPos = new vscode.Position(editor.document.lineCount - 2, 8);
        const list = await vscode.commands.executeCommand("vscode.executeCompletionItemProvider", editor.document.uri, pos);
        const labels = list.items.map(i => typeof i.label === "string" ? i.label : i.label.label);
        assert.ok(labels.includes("robot_movej"), labels.slice(0, 20).join(","));
        const hovers = await vscode.commands.executeCommand("vscode.executeHoverProvider", editor.document.uri, hoverPos);
        assert.ok(hovers.some(h => h.contents.some(c => (c.value ?? c).includes("robot_movej(joint_position"))));
        editor.selection = new vscode.Selection(pos, pos);
        await vscode.commands.executeCommand("editor.action.triggerSuggest");
        await sleep(1500);
        screenshot("02_completion");
        await vscode.commands.executeCommand("hideSuggestWidget");
        await vscode.commands.executeCommand("workbench.action.files.revert");
    });
    await check("edit a global as JSON in an editor", async () => {
        await vscode.commands.executeCommand("pyri.editGlobal", { name: "greeting" });
        const ed = await until(() => vscode.window.activeTextEditor?.document.uri.path === "/globals/greeting.json" && vscode.window.activeTextEditor, 10000, "global editor");
        assert.equal(JSON.parse(ed.document.getText()), "hello");
        await ed.edit(b => b.replace(new vscode.Range(0, 0, ed.document.lineCount, 0), "\"set from VS Code\"\n"));
        assert.ok(await ed.document.save());
        assert.equal((await ext.call("get_global", "greeting")).value, "set from VS Code");
        await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    });
    // Globals → Export and Import in the mirrored panel save and open files through the host (VSCodeWebUIBrowser.save_file
    // and open_file → the extension's file dialogs). The dialogs are replaced here; the bytes cross JS and Python both ways
    await check("panel files: export and import through the host's file dialogs", async () => {
        const saved = [];
        const dialogs = ext.rt.fileDialogs;
        ext.rt.fileDialogs = {
            save: async (filename, data, mimeType) => { saved.push({ filename, data: Buffer.from(data), mimeType }); return true; },
            open: dialogs.open,
        };
        // The real open path (workspace.fs gives a Buffer), with only the dialog stubbed
        const showOpen = vscode.window.showOpenDialog;
        vscode.window.showOpenDialog = async () => {
            const f = path.join(out, "vscode_xfer.json");
            fs.writeFileSync(f, saved[0].data);
            return [vscode.Uri.file(f)];
        };
        try {
            const res = await ext.rt.pyodide.runPythonAsync(`
import json
from pyri_vscode_host import bootstrap
from pyri.webui_browser.variable_transfer_ui import export_file, import_file
core = bootstrap.core
db = core.device_manager.get_device_subscription("variable_storage").GetDefaultClient()
data, info = await export_file(db, "globals", ["greeting"], "rr-json-b64")
await core.save_file(info.filename, data, info.mime_type)
name, data2 = await core.open_file(".json")
r = await import_file(db, "globals", data2, name, "", "vscode_xfer_copy", overwrite=True)
copied = (await db.async_getf_variable_value("globals", "vscode_xfer_copy", None)).data
original = (await db.async_getf_variable_value("globals", "greeting", None)).data
await db.async_delete_variable("globals", "vscode_xfer_copy", None)
json.dumps({"ok": r.ok, "items": [(i.name, i.action) for i in r.items], "same": data2 == data,
            "copied": copied == original})
`);
            const r = JSON.parse(res);
            assert.equal(saved[0].filename, "greeting.json");
            assert.equal(saved[0].mimeType, "application/json");
            assert.equal(JSON.parse(saved[0].data.toString("utf-8"))["$type"], "string");
            assert.ok(r.ok && r.same && r.copied, res);
            assert.equal(r.items.length, 1);
            assert.equal(r.items[0][0], "vscode_xfer_copy");
        } finally {
            ext.rt.fileDialogs = dialogs;
            vscode.window.showOpenDialog = showOpen;
        }
    });
    await check("Globals tree export and import commands", async () => {
        const top = await ext.globalsTree.getChildren();
        const greeting = top.find(x => x.name === "greeting");
        const bundle = top.find(x => x.type === "bundle" && x.name === "vscode_capture");
        // One global, from its item's menu (clicked item, selection)
        const one = vscode.Uri.file(path.join(out, "vscode_export_greeting.json"));
        assert.ok(await vscode.commands.executeCommand("pyri.exportGlobals", greeting, [greeting],
                                                       { uri: one, format: "rr-json" }));
        const doc = JSON.parse(fs.readFileSync(one.fsPath, "utf-8"));
        assert.equal(doc["$type"], "string");
        assert.equal(doc["$pyri-variable"].name, "greeting");
        // A global and a bundle selected together: the bundle brings its members
        const many = vscode.Uri.file(path.join(out, "vscode_export_many.json"));
        await vscode.commands.executeCommand("pyri.exportGlobals", greeting, [greeting, bundle],
                                             { uri: many, format: "rr-json-b64" });
        const map = JSON.parse(fs.readFileSync(many.fsPath, "utf-8"));
        assert.equal(map["$type"], "varvalue{string}");
        assert.deepEqual(Object.keys(map["$value"]).sort(), ["greeting", "vscode_capture", "vscode_capture_state"]);

        try {
            // Import under a new name; then again without overwrite (skipped), then with
            let r = await vscode.commands.executeCommand("pyri.importGlobals", one,
                                                         { name: "vscode_imported", overwrite: false, confirmed: true });
            assert.ok(r?.ok, JSON.stringify(r));
            assert.deepEqual(r.items.map(i => [i.name, i.action]), [["vscode_imported", "add"]]);
            assert.equal((await ext.call("get_global", "vscode_imported")).value, doc["$value"]);
            await until(async () => (await ext.globalsTree.getChildren()).some(g => g.name === "vscode_imported"),
                        15000, "the Globals tree shows the import");
            await ext.call("set_global", "vscode_imported", JSON.stringify("changed"));
            r = await vscode.commands.executeCommand("pyri.importGlobals", one,
                                                     { name: "vscode_imported", overwrite: false, confirmed: true });
            assert.equal(r.items[0].action, "skip");
            r = await vscode.commands.executeCommand("pyri.importGlobals", one,
                                                     { name: "vscode_imported", overwrite: true, confirmed: true });
            assert.equal(r.items[0].action, "overwrite");
            assert.equal((await ext.call("get_global", "vscode_imported")).value, doc["$value"]);
            // A txt file needs the type
            const txt = vscode.Uri.file(path.join(out, "vscode_number.txt"));
            fs.writeFileSync(txt.fsPath, "2.5\n");
            r = await vscode.commands.executeCommand("pyri.importGlobals", txt,
                                                     { name: "vscode_number", datatype: "double", overwrite: false,
                                                       details: { doc: "a number", tags: [] }, confirmed: true });
            assert.ok(r?.ok, JSON.stringify(r));
            const v = (await ext.call("get_global", "vscode_number")).value;
            assert.equal(Array.isArray(v) ? v[0] : v, 2.5);
            const numberDoc = await ext.rt.pyodide.runPythonAsync(`
from pyri_vscode_host import bootstrap
db = bootstrap.core.device_manager.get_device_subscription("variable_storage").GetDefaultClient()
(await db.async_getf_variable_info("globals", "vscode_number", None)).doc
`);
            assert.equal(numberDoc, "a number");

            // From elsewhere: a map of values (one global per entry, or one), and plain JSON (needs the type)
            const map = vscode.Uri.file(path.join(out, "vscode_map.json"));
            fs.writeFileSync(map.fsPath, JSON.stringify({ "$type": "varvalue{string}", "$value": {
                vscode_map_a: { "$type": "double", "$value": 1.5 }, vscode_map_b: { "$type": "string", "$value": "x" } } }));
            r = await vscode.commands.executeCommand("pyri.importGlobals", map,
                                                     { overwrite: false, split: true, details: {}, confirmed: true });
            assert.ok(r?.ok, JSON.stringify(r));
            assert.deepEqual(r.items.map(i => i.name).sort(), ["vscode_map_a", "vscode_map_b"]);
            r = await vscode.commands.executeCommand("pyri.importGlobals", map,
                                                     { name: "vscode_map", overwrite: false, split: false, details: {},
                                                       confirmed: true });
            assert.deepEqual(r.items.map(i => [i.name, i.datatype]), [["vscode_map", "varvalue{string}"]]);
            const plain = vscode.Uri.file(path.join(out, "vscode_plain.json"));
            fs.writeFileSync(plain.fsPath, "[[1, 2], [3, 4]]");
            r = await vscode.commands.executeCommand("pyri.importGlobals", plain,
                                                     { name: "vscode_plain", datatype: "int32[*]", overwrite: false,
                                                       details: {}, confirmed: true });
            assert.ok(r?.ok, JSON.stringify(r));
            assert.deepEqual((await ext.call("get_global", "vscode_plain")).value, [[1, 2], [3, 4]]);
        } finally {
            await ext.rt.pyodide.runPythonAsync(`
from pyri_vscode_host import bootstrap
db = bootstrap.core.device_manager.get_device_subscription("variable_storage").GetDefaultClient()
for n in ("vscode_imported", "vscode_number", "vscode_map_a", "vscode_map_b", "vscode_map", "vscode_plain"):
    try:
        await db.async_delete_variable("globals", n, None)
    except Exception:
        pass
`);
            await ext.globalsTree.refresh();
        }
    });
    // Changes made elsewhere (here through the bridge, without the tree commands or the pyri: file system) reach
    // the trees and the open editors through the variable storage's change notifications
    await check("trees and open editors follow changes made elsewhere", async () => {
        await until(() => ext.changeNotifications, 15000, "change notifications");
        await ext.call("new_procedure", "vscode_elsewhere", "pyri");
        await until(async () => (await ext.proceduresTree.getChildren()).some(p => p.name === "vscode_elsewhere"),
                    15000, "the Procedures tree shows the new procedure");

        const ed = await vscode.window.showTextDocument(
            await vscode.workspace.openTextDocument(api.procedureUri("vscode_elsewhere")), { preview: false });
        await ext.call("set_procedure", "vscode_elsewhere", "def vscode_elsewhere():\n    print('changed elsewhere')\n");
        await until(() => ed.document.getText().includes("changed elsewhere"), 15000, "the open editor reloads");

        // An unsaved edit, then a change elsewhere: saving must not overwrite that change
        await ed.edit(b => b.insert(new vscode.Position(0, 0), "# unsaved edit\n"));
        await ext.call("set_procedure", "vscode_elsewhere", "def vscode_elsewhere():\n    print('changed again')\n");
        await sleep(1500);
        assert.ok(ed.document.isDirty);
        assert.equal(await ed.document.save(), false, "saved over a change made elsewhere");
        assert.match(await ext.call("get_procedure", "vscode_elsewhere"), /changed again/);
        await vscode.commands.executeCommand("workbench.action.files.revert");
        assert.match(ed.document.getText(), /changed again/);
        await vscode.commands.executeCommand("workbench.action.closeActiveEditor");

        await ext.call("set_global", "greeting", JSON.stringify("changed elsewhere"));
        await until(async () => (await ext.globalsTree.getChildren()).find(g => g.name === "greeting")?.value === "changed elsewhere",
                    15000, "the Globals tree shows the new value");

        await ext.call("delete_procedure", "vscode_elsewhere");
        await until(async () => !(await ext.proceduresTree.getChildren()).some(p => p.name === "vscode_elsewhere"),
                    15000, "the Procedures tree drops the deleted procedure");
    });
    await check("new procedure, copy, rename, delete (tree commands)", async () => {
        await ext.call("new_procedure", "vscode_new", "pyri");
        await ext.call("set_procedure", "vscode_new", "def vscode_new():\n    print('copied and renamed')\n");
        // A copy runs: its function is renamed with it
        await ext.call("copy_procedure", "vscode_new", "vscode_copy");
        assert.match(await ext.call("get_procedure", "vscode_copy"), /^def vscode_copy\(\):/);
        assert.deepEqual((await ext.call("run_procedure", "vscode_copy")).printed, ["copied and renamed"]);
        await vscode.commands.executeCommand("pyri.deleteProcedure", { name: "vscode_copy" }, true);

        // Rename, with the procedure open: the editor follows it, the old name is gone, and it still runs
        const uid = (await ext.call("read_variable", "procedure", "vscode_new")).uid;
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(api.procedureUri("vscode_new")));
        await vscode.commands.executeCommand("pyri.renameProcedure", { name: "vscode_new", kind: "pyri" }, "vscode_renamed");
        const procs = await ext.call("list_procedures");
        assert.ok(procs.some(p => p.name === "vscode_renamed") && !procs.some(p => p.name === "vscode_new"));
        assert.equal((await ext.call("read_variable", "procedure", "vscode_renamed")).uid, uid, "not the same variable");
        await until(() => vscode.window.activeTextEditor?.document.uri.path === "/procedures/vscode_renamed.py" &&
                          /^def vscode_renamed\(\):/.test(vscode.window.activeTextEditor.document.getText()),
                    15000, "the open editor follows the rename");
        assert.deepEqual((await ext.call("run_procedure", "vscode_renamed")).printed, ["copied and renamed"]);
        await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
        // Renaming onto another procedure is refused
        await ext.call("new_procedure", "vscode_other", "pyri");
        await assert.rejects(ext.fs.rename(api.procedureUri("vscode_renamed"), api.procedureUri("vscode_other"),
                                           { overwrite: false }));
        assert.match(await ext.call("get_procedure", "vscode_other"), /^def vscode_other\(\):/);

        // A global
        const greeting = await ext.call("read_variable", "globals", "greeting");
        try {
            await vscode.commands.executeCommand("pyri.renameGlobal", { name: "greeting" }, "vscode_greeting");
            const renamedGreeting = await ext.call("read_variable", "globals", "vscode_greeting");
            assert.deepEqual([renamedGreeting.value, renamedGreeting.uid], [greeting.value, greeting.uid]);
            await until(async () => { await ext.globalsTree.refresh();
                                      return (await ext.globalsTree.getChildren()).some(g => g.name === "vscode_greeting"); },
                        15000, "the Globals tree shows the renamed global");
        } finally {
            await ext.call("rename_variable", "globals", "vscode_greeting", "greeting").catch(() => {});
        }

        for (const n of ["vscode_renamed", "vscode_other"]) {
            await vscode.commands.executeCommand("pyri.deleteProcedure", { name: n }, true);
        }
        await ext.proceduresTree.refresh();
        assert.ok(!(await ext.proceduresTree.getChildren()).some(p => p.name.startsWith("vscode_")));
    });

    // User modules: pyri:/user_modules/<name>.py, unrestricted Python that the sandbox loads for each run
    await check("user module: new, edit, import another, run its procedure, stubs", async () => {
        await vscode.commands.executeCommand("pyri.newUserModule", "vscode_mod");
        const uri = api.userModuleUri("vscode_mod");
        const ed = await until(() => vscode.window.activeTextEditor?.document.uri.toString() === uri.toString() &&
                               vscode.window.activeTextEditor, 10000, "the new module's editor");
        assert.equal(ed.document.languageId, "python");
        assert.match(ed.document.getText(), /^from pyri\.user_module import sandbox_function, procedure\n\n\n@procedure\ndef hello\(\):/);
        await until(async () => (await ext.userModulesTree.getChildren()).some(m => m.name === "vscode_mod"), 15000,
                    "the User Modules tree shows the module");
        const item = ext.userModulesTree.getTreeItem((await ext.userModulesTree.getChildren()).find(m => m.name === "vscode_mod"));
        assert.equal(item.contextValue, "pyriUserModule");
        // Invalid names are refused
        await vscode.commands.executeCommand("pyri.newUserModule", "Bad_Name");
        await assert.rejects(vscode.workspace.fs.writeFile(api.userModuleUri("bad_"), Buffer.from("x = 1\n")));
        assert.ok(!(await ext.call("list_user_modules")).some(m => m.name === "Bad_Name" || m.name === "bad_"));

        // A second module, created as a file, that the first imports
        await vscode.workspace.fs.writeFile(api.userModuleUri("vscode_lib"),
                                            Buffer.from("def greeting(name):\n    return f'Hello {name} from vscode_lib'\n"));
        await ed.edit(b => b.replace(new vscode.Range(0, 0, ed.document.lineCount, 0),
            "from pyri.user_module import sandbox_function, procedure\nfrom pyri_user_modules import vscode_lib\n\n\n" +
            "@procedure\ndef hello():\n    print(vscode_lib.greeting('VS Code'))\n\n\n" +
            "@procedure\ndef twice(text: str, n: int):\n    \"\"\"Print text n times\"\"\"\n    for _ in range(n):\n        print(text)\n"));
        assert.ok(await ed.document.save(), "save failed");

        // The module's procedures in the Procedures tree, after the change
        const twice = await until(async () => (await ext.proceduresTree.getChildren()).find(p => p.name === "vscode_mod.twice"),
                                  15000, "vscode_mod.twice in the Procedures tree");
        const twiceItem = ext.proceduresTree.getTreeItem(twice);
        assert.equal(twiceItem.description, "User module (text: str, n: int)");
        assert.match(twiceItem.contextValue, /^pyriModuleProcedure/);
        // Run from the tree; and from a module's editor title, which saves the modules first and runs the module's
        // procedure (picked from a list when it has several)
        const res = await vscode.commands.executeCommand("pyri.runProcedure", { name: "vscode_mod.hello", kind: "module" });
        assert.ok(res?.ok, JSON.stringify(res));
        assert.deepEqual(res.printed, ["Hello VS Code from vscode_lib"]);
        const lib = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(api.userModuleUri("vscode_lib")));
        await lib.edit(b => b.insert(new vscode.Position(0, 0), "from pyri.user_module import procedure\n\n\n@procedure\ndef lib_proc():\n    print('lib proc')\n\n\n"));
        const res2 = await vscode.commands.executeCommand("pyri.runProcedure", api.userModuleUri("vscode_lib"));
        assert.ok(res2?.ok, JSON.stringify(res2));
        assert.deepEqual(res2.printed, ["lib proc"]);
        assert.ok(!lib.document.isDirty, "Run saves the module first");
        await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
        // Opening a module procedure goes to its def
        await vscode.commands.executeCommand("pyri.openProcedure", twice);
        await until(() => vscode.window.activeTextEditor?.document.uri.toString() === uri.toString() &&
                    vscode.window.activeTextEditor.selection.active.line === 10, 10000, "the editor at def twice");

        // Python stubs for Pylance
        await until(async () => (await fs.promises.readFile(path.join(ext.stubsDir, "pyri_user_modules", "vscode_mod.py"), "utf8"))
                    .includes("def twice"), 10000, "the module's stub");
        assert.match(await fs.promises.readFile(path.join(ext.stubsDir, "pyri", "user_module", "__init__.pyi"), "utf8"),
                     /def sandbox_function\(/);
        // pyri.pylance is off by default: no VS Code settings are changed
        assert.equal(vscode.workspace.getConfiguration("pyri").get("pylance"), false);
        const extraPaths = vscode.workspace.getConfiguration("python.analysis").inspect("extraPaths");
        assert.equal(extraPaths?.globalValue ?? extraPaths?.workspaceValue, undefined);
        screenshot("09_user_module");
    });
    await check("an extension module's procedure (from an installed package) opens no editor", async () => {
        const before = vscode.window.visibleTextEditors.length;
        const res = await vscode.commands.executeCommand("pyri.openProcedure",
            { name: "vscode_pkg.greet", kind: "module", module: "vscode_pkg", parameters: [], extensionModule: true });
        assert.equal(res, undefined);
        assert.equal(vscode.window.visibleTextEditors.length, before);
        assert.ok(!vscode.window.visibleTextEditors.some(e => e.document.uri.path.includes("vscode_pkg")));
    });
    await check("user module load errors as Problems", async () => {
        const uri = api.userModuleUri("vscode_mod");
        const ed = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
        // The last line is empty (the file ends with a newline): the error goes there
        const line = ed.document.lineCount - 1;
        await ed.edit(b => b.insert(new vscode.Position(line, 0), "value = undefined_name\n"));
        assert.ok(await ed.document.save());
        const diags = await until(() => { const d = vscode.languages.getDiagnostics(uri); return d.length && d; },
                                  15000, "a Problem on vscode_mod.py");
        assert.equal(diags.length, 1, JSON.stringify(diags));
        assert.equal(diags[0].range.start.line, line, JSON.stringify(diags[0].range));
        assert.match(diags[0].message, /NameError: name 'undefined_name' is not defined/);
        assert.equal(diags[0].severity, vscode.DiagnosticSeverity.Error);
        // The sandbox sends the column: the Problem starts at undefined_name
        assert.equal(diags[0].range.start.character, "value = ".length, JSON.stringify(diags[0].range));
        // A module importing a broken one: the Problem is on its import line, with the other module's line related
        await vscode.workspace.fs.writeFile(api.userModuleUri("vscode_user"),
                                            Buffer.from("import math\nfrom pyri_user_modules import vscode_mod\n"));
        const userDiags = await until(() => { const d = vscode.languages.getDiagnostics(api.userModuleUri("vscode_user"));
                                              return d.length && d; }, 15000, "a Problem on vscode_user.py");
        assert.equal(userDiags[0].range.start.line, 1);
        assert.equal(userDiags[0].relatedInformation[0]?.location.uri.toString(), uri.toString());
        await sleep(1000);
        screenshot("10_user_module_problem");
        // Fixed: the Problems go away
        await ed.edit(b => b.replace(new vscode.Range(line, 0, line + 1, 0), ""));
        assert.ok(await ed.document.save());
        await until(() => vscode.languages.getDiagnostics(uri).length === 0 &&
                    vscode.languages.getDiagnostics(api.userModuleUri("vscode_user")).length === 0, 15000, "Problems cleared");
        await vscode.commands.executeCommand("pyri.deleteUserModule", "vscode_user", true);
        await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
        // A Python procedure that can't be parsed: a Problem on its line
        await ext.call("new_procedure", "vscode_bad_proc", "pyri");
        try {
            await ext.call("set_procedure", "vscode_bad_proc", "def vscode_bad_proc():\n    x = (\n");
            const procUri = api.procedureUri("vscode_bad_proc");
            const procDiags = await until(() => { const d = vscode.languages.getDiagnostics(procUri); return d.length && d; },
                                          15000, "a Problem on vscode_bad_proc.py");
            assert.equal(procDiags[0].range.start.line, 1, JSON.stringify(procDiags[0].range));
            assert.match(procDiags[0].message, /Procedure "vscode_bad_proc"/);
        } finally {
            await ext.call("delete_procedure", "vscode_bad_proc").catch(() => {});
        }
    });
    await check("user module: rename (editor follows), copy, delete", async () => {
        const uid = (await ext.call("read_variable", "user_module", "vscode_mod")).uid;
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(api.userModuleUri("vscode_mod")));
        await vscode.commands.executeCommand("pyri.renameUserModule", { name: "vscode_mod" }, "vscode_mod2");
        assert.equal((await ext.call("read_variable", "user_module", "vscode_mod2")).uid, uid, "not the same variable");
        assert.ok(!(await ext.call("list_user_modules")).some(m => m.name === "vscode_mod"));
        await until(() => vscode.window.activeTextEditor?.document.uri.path === "/user_modules/vscode_mod2.py", 15000,
                    "the open editor follows the rename");
        await until(async () => (await ext.proceduresTree.getChildren()).some(p => p.name === "vscode_mod2.hello"), 15000,
                    "the renamed module's procedures");
        assert.deepEqual((await ext.call("run_procedure", "vscode_mod2.hello")).printed, ["Hello VS Code from vscode_lib"]);
        await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
        await vscode.commands.executeCommand("pyri.copyUserModule", { name: "vscode_mod2" }, "vscode_mod3");
        assert.match((await ext.call("read_variable", "user_module", "vscode_mod3")).value, /def twice/);
        for (const n of ["vscode_mod2", "vscode_mod3", "vscode_lib"]) {
            await vscode.commands.executeCommand("pyri.deleteUserModule", { name: n }, true);
        }
        assert.ok(!(await ext.call("list_user_modules")).some(m => m.name.startsWith("vscode_")));
        await until(async () => !(await ext.userModulesTree.getChildren()).some(m => m.name.startsWith("vscode_")) &&
                    !(await ext.proceduresTree.getChildren()).some(p => p.name.startsWith("vscode_")), 15000,
                    "the trees drop the deleted modules");
    });

    for (const id of ["jog", "program_main_main", "camera_list", "devices"]) {
        await check(`mirrored panel tab: ${id}`, async () => {
            const view = await ext.showPanel(id);
            await until(() => view.panelMirror, 15000, `${id} mirror (webview ready)`);
            const r = await until(() => view.rendered || view.errors, 15000, `${id} rendered in the webview`);
            assert.ok(!view.errors, JSON.stringify(view.errors));
            assert.ok(r.nodes > 10, JSON.stringify(r));
            assert.equal(r.overlayNodes, 0, "overlays mirrored when there are none: " + JSON.stringify(r));
            await sleep(2000);
            screenshot(`03_panel_${id}`);
        });
    }
    await check("jog the robot from the Jogging tab (webview -> mirror -> runtime -> robotics_jog)", async () => {
        const jog = await ext.showPanel("jog");
        await until(() => jog.rendered, 15000, "jog rendered");
        const doc = ext.rt.window.document;
        const j1 = () => parseFloat(doc.querySelector("#joint_pos_0").textContent);
        const press = async (text, events) => assert.ok((await jog.testInput(text, events)).ok, `no element "${text}"`);
        await press("Enable Jog", ["click"]);
        await until(() => doc.querySelector("#jog_panel_component").textContent.includes("Mode: Jog"), 15000, "jog mode");
        await press("100%", ["click"]);
        const before = j1();
        await press("J1-", ["pointerdown"]);
        await sleep(2000);
        await press("J1-", ["pointerup"]);
        await sleep(1000);
        const after = j1();
        assert.ok(after < before - 1, `J1 went from ${before} to ${after}`);
        await sleep(1000);
        assert.ok(Math.abs(j1() - after) < 0.5, "J1 kept moving after the release");
        // Jog back up, so repeated runs on the same stack don't walk J1 into its limit
        await press("J1+", ["pointerdown"]);
        await sleep(2000);
        await press("J1+", ["pointerup"]);
        screenshot("05_jogged");
    });
    await check("a mirrored panel tab rebuilds after being hidden", async () => {
        const jog = ext.panels.get("jog");
        await ext.showPanel("program_main_main");
        await until(() => !jog.panelMirror, 10000, "jog mirror disposed while hidden");
        await ext.showPanel("jog");
        await until(() => jog.panelMirror, 10000, "jog mirror rebuilt");
    });
    await check("a dialog shows only in the tab it was opened from (two tabs side by side)", async () => {
        const devices = await ext.showPanel("devices");
        const jog = await ext.showPanel("jog");
        await vscode.commands.executeCommand("workbench.action.moveEditorToNextGroup");
        await until(() => devices.panelMirror && jog.panelMirror && devices.panel.visible && jog.panel.visible, 15000,
                    "Devices and Jogging both showing");
        await until(() => jog.rendered && devices.rendered, 15000, "both rendered");
        assert.ok((await devices.testInput("Add Device", ["click"])).ok, "no Add Device button");
        const shown = await until(async () => {
            const o = await devices.probeOverlay();
            return o.modals.includes("Add Device") && o;
        }, 15000, "Add Device dialog in the Devices tab");
        await sleep(1000);
        screenshot("07_dialog_one_tab");
        const other = await jog.probeOverlay();
        assert.equal(other.nodes, 0, `the Jogging tab shows the dialog too: ${JSON.stringify(other)} (Devices: ${JSON.stringify(shown)})`);
        // Close it from the dialog's own button, in the tab that shows it
        assert.ok((await devices.testInput("Close", ["click"])).ok, "no Close button");
        await until(async () => !(await devices.probeOverlay()).modals.includes("Add Device"), 15000, "dialog closed");
        await vscode.commands.executeCommand("workbench.action.joinAllGroups");
    });
    await check("an in-page dialog (pyri.webui_browser.dialogs) shows as an overlay over the tab", async () => {
        const devices = await ext.showPanel("devices");
        await until(() => devices.rendered, 15000, "Devices rendered");
        assert.ok((await devices.testInput("New Configuration...", ["click"])).ok, "no New Configuration... item");
        const shown = await until(async () => {
            const o = await devices.probeOverlay();
            return o.dialogs.some(d => d.text.startsWith("New configuration")) && o;
        }, 15000, "New configuration dialog in the Devices tab");
        const d = shown.dialogs[0];
        assert.equal(d.position, "fixed", `the dialog is not an overlay: ${JSON.stringify(shown)}`);
        assert.ok(d.top >= 0 && d.bottom <= d.height, `the dialog is not in the view: ${JSON.stringify(d)}`);
        screenshot("08_dialog_overlay");
        assert.ok((await devices.testInput("Cancel", ["click"])).ok, "no Cancel button");
        await until(async () => (await devices.probeOverlay()).dialogs.length === 0, 15000, "dialog closed");
    });
    await check("Blockly procedure: edit in the Blockly editor, save, run", async () => {
        await ext.call("new_procedure", "vscode_blockly", "blockly");
        await ext.proceduresTree.refresh();
        const uri = api.procedureUri("vscode_blockly", "blockly");
        // The tree item's command: through the WebUI's open path and the VS Code host, to the custom editor
        await vscode.commands.executeCommand("pyri.openProcedure", { name: "vscode_blockly" });
        const ed = await until(() => ext.blocklyEditor.editors.get(uri.toString()), 15000, "Blockly editor opened");
        const loaded = await until(() => ed.state.loaded || (ed.state.errors.length && ed.state.errors), 20000, "Blockly loaded");
        assert.equal(ed.state.errors.length, 0, JSON.stringify(ed.state.errors));
        assert.equal(loaded.blocks, 1, "the new procedure's procedures_defnoreturn block");
        const doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
        assert.ok(doc && !doc.isDirty, "opening must not make the document dirty");
        assert.equal(vscode.window.tabGroups.activeTabGroup.activeTab?.input?.viewType, "pyri.blocklyEditor");

        const done = await ed.state.testAddPrint("Hello from Blockly");
        assert.equal(done.blocks, 3);
        await until(() => doc.isDirty, 5000, "document dirty after the workspace edit");
        assert.match(doc.getText(), /text_print/);
        await sleep(1500);
        screenshot("04_blockly");

        // Run from the editor title (the active custom editor): saves first, then the sandbox compiles the blocks
        const res = await vscode.commands.executeCommand("pyri.runProcedure");
        assert.ok(res?.ok, JSON.stringify(res));
        assert.deepEqual(res.printed, ["Hello from Blockly"]);
        assert.ok(!doc.isDirty);
        assert.match(await ext.call("get_procedure", "vscode_blockly"), /Hello from Blockly/);

        // A run with a 3 s wait before the print: the time_wait block is highlighted while it runs
        await ext.rt.pyodide.runPythonAsync(`
import json
from pyri_vscode_host import bridge
db = await bridge._client("variable_storage")
src = json.loads((await db.async_getf_variable_value("procedure", "vscode_blockly", None)).data)
def _add_wait(block):
    stack = block.get("inputs", {}).get("STACK")
    if stack:
        stack["block"] = {"type": "time_wait", "id": "vscode_wait_block", "fields": {"WAIT_TIME": 3},
                          "next": {"block": stack["block"]}}
for b in src["blocks"]["blocks"]:
    _add_wait(b)
from RobotRaconteur.Client import RR
await db.async_setf_variable_value("procedure", "vscode_blockly", RR.VarValue(json.dumps(src), "string"), None)
`);
        await until(() => ed.state.loaded && doc.getText().includes("vscode_wait_block"), 10000, "wait block loaded");
        const waiting = vscode.commands.executeCommand("pyri.runProcedure", "vscode_blockly");
        const shown = await until(() => ed.state.highlighted?.ids.includes("vscode_wait_block") && ed.state.highlighted,
                                  10000, "time_wait block highlighted");
        assert.equal(shown.warning, null);
        await sleep(500);
        screenshot("10_blockly_execution_highlight");
        const res2 = await waiting;
        assert.ok(res2?.ok, JSON.stringify(res2));
        await until(() => ed.state.highlighted?.ids.length === 0, 10000, "block highlight cleared after the run");

        // Close and reopen: the blocks come back from variable_storage
        ed.panel.dispose();
        await sleep(500);
        await vscode.commands.executeCommand("vscode.openWith", uri, "pyri.blocklyEditor");
        const ed2 = await until(() => ext.blocklyEditor.editors.get(uri.toString())?.state.loaded && ext.blocklyEditor.editors.get(uri.toString()), 20000, "reopened");
        assert.equal(ed2.state.loaded.blocks, 4);
        ed2.panel.dispose();
        await ext.call("delete_procedure", "vscode_blockly");
    });
    // The PyRI debugger (extension/debug_adapter.cjs): DAP messages from the adapter, for the checks
    const dapMessages = [];
    ext.context.subscriptions.push(vscode.debug.registerDebugAdapterTrackerFactory("pyri", {
        createDebugAdapterTracker: () => ({ onDidSendMessage: (m) => dapMessages.push(m) }),
    }));
    const stoppedEvents = () => dapMessages.filter(m => m.type === "event" && m.event === "stopped");
    const waitStopped = (n, what) => until(() => stoppedEvents()[n - 1], 20000, what);
    async function attachDebugger() {
        dapMessages.length = 0;
        // The new session (another session, such as debugpy's, may stay the active one)
        const started = new Promise(resolve => {
            const sub = vscode.debug.onDidStartDebugSession(s => {
                if (s.type === "pyri") { sub.dispose(); resolve(s); }
            });
        });
        assert.ok(await vscode.debug.startDebugging(undefined,
            { type: "pyri", request: "attach", name: "PyRI test" }), "startDebugging failed");
        const session = await Promise.race([started, sleep(10000).then(() => { throw new Error("no pyri session"); })]);
        await until(() => dapMessages.some(m => m.type === "response" && m.command === "configurationDone"), 10000,
                    "configurationDone");
        return session;
    }
    async function variablesOf(session, frameId) {
        const { scopes } = await session.customRequest("scopes", { frameId });
        const { variables } = await session.customRequest("variables",
            { variablesReference: scopes[0].variablesReference });
        return Object.fromEntries(variables.map(v => [v.name, v]));
    }

    await check("PyRI debugger: a user module breakpoint, the stack, variables, step out, continue, detach", async () => {
        await ext.call("new_user_module", "vscode_dbg_mod", "from pyri.user_module import sandbox_function\n\n\n"
            + "@sandbox_function\ndef vscode_dbg_double(value):\n    doubled = value * 2\n    return doubled\n");
        await ext.call("new_procedure", "vscode_dbg", "pyri");
        await ext.call("set_procedure", "vscode_dbg",
            "def vscode_dbg():\n    a = 21\n    r = vscode_dbg_double(a)\n    print(r)\n");
        const modUri = api.userModuleUri("vscode_dbg_mod");
        // Line 7: return doubled
        const bp = new vscode.SourceBreakpoint(new vscode.Location(modUri, new vscode.Position(6, 0)));
        vscode.debug.addBreakpoints([bp]);
        try {
            const session = await attachDebugger();
            await until(() => dapMessages.some(m => m.type === "response" && m.command === "setBreakpoints"
                && m.body.breakpoints.some(b => b.verified && b.line === 7)), 10000, "the breakpoint verified");
            const running = vscode.commands.executeCommand("pyri.runProcedure", "vscode_dbg");
            const ev = await waitStopped(1, "stopped at the breakpoint");
            assert.equal(ev.body.reason, "breakpoint");
            const st = await session.customRequest("stackTrace", { threadId: 1 });
            assert.deepEqual(st.stackFrames.map(f => [f.name, f.line]),
                             [["vscode_dbg_mod.vscode_dbg_double", 7], ["vscode_dbg", 3]]);
            assert.equal(vscode.Uri.parse(st.stackFrames[0].source.path).toString(), modUri.toString());
            const v = await variablesOf(session, st.stackFrames[0].id);
            assert.equal(v.value.value, "21");
            assert.equal(v.doubled.value, "42");
            assert.equal(v.doubled.type, "int");
            assert.match(ext.executionHighlighter.status.text, /robot motion is not held/);
            await sleep(1000);
            screenshot("11_debugger_paused");
            await session.customRequest("stepOut", { threadId: 1 });
            const ev2 = await waitStopped(2, "stopped after step out");
            assert.equal(ev2.body.reason, "step");
            const st2 = await session.customRequest("stackTrace", { threadId: 1 });
            assert.deepEqual(st2.stackFrames.map(f => [f.name, f.line]), [["vscode_dbg", 4]]);
            assert.equal((await variablesOf(session, st2.stackFrames[0].id)).r.value, "42");
            await session.customRequest("continue", { threadId: 1 });
            const res = await running;
            assert.ok(res?.ok, JSON.stringify(res));
            assert.deepEqual(res.printed, ["42"]);
            // Detached, the breakpoint no longer applies
            await vscode.debug.stopDebugging(session);
            await until(() => !vscode.debug.activeDebugSession, 10000, "session ended");
            const res2 = await vscode.commands.executeCommand("pyri.runProcedure", "vscode_dbg");
            assert.ok(res2?.ok, JSON.stringify(res2));
        } finally {
            vscode.debug.removeBreakpoints([bp]);
            if (vscode.debug.activeDebugSession) await vscode.debug.stopDebugging();
            await ext.call("stop_all");
            await ext.call("delete_procedure", "vscode_dbg");
            await ext.call("delete_user_module", "vscode_dbg_mod");
        }
    });

    await check("PyRI debugger: a Blockly breakpoint, shown with the Blockly variable names", async () => {
        const name = "vscode_dbg_blockly";
        await ext.call("new_procedure", name, "blockly");
        const setVar = (id, varId, num, next) => ({ type: "variables_set", id, fields: { VAR: { id: varId } },
            inputs: { VALUE: { block: { type: "math_number", fields: { NUM: num } } } }, ...(next ? { next } : {}) });
        await ext.call("set_procedure", name, JSON.stringify({
            blocks: { languageVersion: 0, blocks: [{ type: "procedures_defnoreturn", id: "proc", x: 20, y: 20,
                fields: { NAME: name },
                inputs: { STACK: { block: setVar("set1", "v1", 5, { block: setVar("set2", "v2", 7) }) } } }] },
            variables: [{ name: "my var", id: "v1" }, { name: "print", id: "v2" }],
        }));
        const uri = api.procedureUri(name, "blockly");
        await vscode.commands.executeCommand("vscode.openWith", uri, "pyri.blocklyEditor");
        const ed = await until(() => ext.blocklyEditor.editors.get(uri.toString())?.state.loaded
            && ext.blocklyEditor.editors.get(uri.toString()), 20000, "Blockly editor loaded");
        try {
            ed.state.testToggleBreakpoint("set2");
            await until(() => ed.state.breakpoints?.includes("set2"), 5000, "the Blockly breakpoint");
            const session = await attachDebugger();
            const running = vscode.commands.executeCommand("pyri.runProcedure", name);
            const ev = await waitStopped(1, "stopped at the Blockly breakpoint");
            assert.equal(ev.body.reason, "breakpoint");
            const st = await session.customRequest("stackTrace", { threadId: 1 });
            const top = st.stackFrames[0];
            assert.equal(top.name, `${name} (block set2)`);
            assert.equal(top.line, 0);
            assert.ok(top.source.path.endsWith(`/procedures/${name}.blockly`), top.source.path);
            await until(() => ed.state.highlighted?.ids.includes("set2"), 10000, "the paused block highlighted");
            const v = await variablesOf(session, top.id);
            assert.equal(v["my var"]?.value, "5", JSON.stringify(Object.keys(v)));
            assert.ok(Object.keys(v).every(n => ["my var", "print"].includes(n)), JSON.stringify(Object.keys(v)));
            await sleep(1000);
            screenshot("12_debugger_blockly_paused");
            await session.customRequest("continue", { threadId: 1 });
            const res = await running;
            assert.ok(res?.ok, JSON.stringify(res));
            await vscode.debug.stopDebugging(session);
        } finally {
            if (vscode.debug.activeDebugSession) await vscode.debug.stopDebugging();
            ed.state.testToggleBreakpoint("set2");
            await ext.call("stop_all");
            ed.panel.dispose();
            await ext.call("delete_procedure", name);
        }
    });

    // A plugin developer's debugger: VS Code's Python debugger (ms-python.debugpy) attached to the stack's sandbox,
    // which runs under debugpy with test/debugpy_plugin (DEBUGPY_SANDBOX=1), at the same time as the PyRI debugger
    if (process.env.PYRI_DEBUGPY_PORT) {
        await check("debugpy: a breakpoint in a sandbox plugin, with the PyRI debugger attached too", async () => {
            assert.ok(vscode.extensions.getExtension("ms-python.debugpy"), "ms-python.debugpy is not installed");
            const pluginUri = vscode.Uri.file("/w/test/debugpy_plugin/pyri_vscode_debugpy_plugin.py");
            const pluginLine = fs.readFileSync(pluginUri.fsPath, "utf8").split("\n")
                .findIndex(l => l.endsWith("# @plugin_bp")) + 1;
            const debugpyMessages = [];
            const trackerSub = vscode.debug.registerDebugAdapterTrackerFactory("debugpy", {
                createDebugAdapterTracker: () => ({ onDidSendMessage: (m) => debugpyMessages.push(m) }),
            });
            const debugpyStopped = () => debugpyMessages.find(m => m.type === "event" && m.event === "stopped");
            await ext.call("new_procedure", "vscode_debugpy", "pyri");
            await ext.call("set_procedure", "vscode_debugpy",
                "def vscode_debugpy():\n    a = 7\n    r = vscode_debugpy_scale(a)\n    print(r)\n");
            const procUri = api.procedureUri("vscode_debugpy");
            const bps = [new vscode.SourceBreakpoint(new vscode.Location(pluginUri, new vscode.Position(pluginLine - 1, 0))),
                         new vscode.SourceBreakpoint(new vscode.Location(procUri, new vscode.Position(2, 0)))];
            vscode.debug.addBreakpoints(bps);
            const sessions = [];
            try {
                const started = new Promise(resolve => {
                    const sub = vscode.debug.onDidStartDebugSession(s => {
                        if (s.type === "debugpy") { sub.dispose(); resolve(s); }
                    });
                });
                assert.ok(await vscode.debug.startDebugging(undefined, {
                    type: "debugpy", request: "attach", name: "Sandbox (debugpy)", justMyCode: false,
                    connect: { host: "127.0.0.1", port: Number(process.env.PYRI_DEBUGPY_PORT) },
                }), "debugpy startDebugging failed");
                const debugpySession = await started;
                sessions.push(debugpySession);
                await until(() => debugpyMessages.some(m => m.type === "response" && m.command === "setBreakpoints"
                    && m.body.breakpoints?.some(b => b.verified && b.line === pluginLine)), 20000,
                            "debugpy verified the plugin breakpoint");
                const pyriSession = await attachDebugger();
                sessions.push(pyriSession);
                const running = vscode.commands.executeCommand("pyri.runProcedure", "vscode_debugpy");
                // The PyRI breakpoint in the procedure first
                const ev = await waitStopped(1, "PyRI stopped at the procedure line");
                assert.equal(ev.body.reason, "breakpoint");
                const st = await pyriSession.customRequest("stackTrace", { threadId: 1 });
                assert.deepEqual(st.stackFrames.map(f => [f.name, f.line]), [["vscode_debugpy", 3]]);
                await pyriSession.customRequest("continue", { threadId: 1 });
                // Then debugpy's breakpoint in the plugin
                const stopped = await until(debugpyStopped, 30000, "debugpy stopped in the plugin");
                assert.equal(stopped.body.reason, "breakpoint");
                const dst = await debugpySession.customRequest("stackTrace", { threadId: stopped.body.threadId });
                const top = dst.stackFrames[0];
                assert.equal(top.source.path, pluginUri.fsPath);
                assert.equal(top.line, pluginLine);
                assert.ok(dst.stackFrames.some(f => f.name === "vscode_debugpy"), JSON.stringify(dst.stackFrames.map(f => f.name)));
                const { scopes } = await debugpySession.customRequest("scopes", { frameId: top.id });
                const { variables } = await debugpySession.customRequest("variables",
                    { variablesReference: scopes[0].variablesReference });
                const vars = Object.fromEntries(variables.map(v => [v.name, v.value]));
                assert.equal(vars.x, "7");
                assert.equal(vars.scaled, "21");
                await sleep(1000);
                screenshot("13_debugpy_plugin_breakpoint");
                await debugpySession.customRequest("continue", { threadId: stopped.body.threadId });
                const res = await running;
                assert.ok(res?.ok, JSON.stringify(res));
                assert.deepEqual(res.printed, ["21"]);
            } finally {
                vscode.debug.removeBreakpoints(bps);
                for (const s of sessions.reverse()) await vscode.debug.stopDebugging(s).catch(() => {});
                trackerSub.dispose();
                await ext.call("stop_all");
                await ext.call("delete_procedure", "vscode_debugpy");
            }
        });
    }

    await check("image global: the image editor (Globals tree, pyri-vision's dialog), edit, save, Save As", async () => {
        // A 64 x 48 PNG image global, with a camera's data_header (kept when the image is saved)
        await ext.rt.pyodide.runPythonAsync(`
import struct, zlib
import numpy as np
from RobotRaconteur.Client import RR, RRN
from pyri.util.variable_storage import new_variable_definition
from pyri_vscode_host import bootstrap
db = bootstrap.core.device_manager.get_device_subscription("variable_storage").GetDefaultClient()
def chunk(kind, body):
    return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)
raw = (b"\\x00" + b"\\xff\\x00\\x00" * 32 + b"\\x00\\x00\\xff" * 32) * 48
png = (b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 64, 48, 8, 2, 0, 0, 0))
       + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
img = RRN.NewStructure("com.robotraconteur.image.CompressedImage", db)
info = RRN.NewStructure("com.robotraconteur.image.ImageInfo", db)
info.width, info.height, info.step, info.encoding = 64, 48, 0, 0x6000
header = RRN.NewStructure("com.robotraconteur.sensordata.SensorDataHeader", db)
header.seqno = 5
info.data_header = header
img.image_info = info
img.data = np.frombuffer(png, dtype=np.uint8)
dt = "com.robotraconteur.image.CompressedImage"
await db.async_add_variable3(new_variable_definition(RRN, db, "globals", "vscode_image", dt, RR.VarValue(img, dt),
                                                     ["kind:image"]), True, None)
`);
        const uri = api.globalImageUri("vscode_image", "png");
        const imageInfo = async () => (await ext.call("read_variable", "globals", "vscode_image")).value.image_info;
        try {
            // Even a small image shows as a summary in the Globals tree, not its bytes
            const listed = (await ext.call("list_globals")).find(g => g.name === "vscode_image");
            assert.match(listed?.summary ?? "", /^64 × 48 PNG image, \d+ KB$/);
            // The Globals tree item's command
            await vscode.commands.executeCommand("pyri.editGlobal",
                { name: "vscode_image", datatype: "com.robotraconteur.image.CompressedImage" });
            const ed = await until(() => ext.imageEditor.editors.get(uri.toString()), 15000, "image editor opened");
            const loaded = await until(() => ed.state.loaded || (ed.state.errors.length && ed.state.errors), 30000, "image loaded");
            assert.equal(ed.state.errors.length, 0, JSON.stringify(ed.state.errors));
            assert.deepEqual([loaded.width, loaded.height], [64, 48]);
            const tab = () => vscode.window.tabGroups.activeTabGroup.activeTab;
            assert.equal(tab()?.input?.viewType, "pyri.imageEditor");
            assert.ok(!tab().isDirty, "opening must not make the document dirty");

            const state = await ed.state.test("rotate", { angle: 90 });
            assert.deepEqual([state.width, state.height], [48, 64]);
            assert.equal(state.menus, 10, "the menus: resize, crop, flip, rotate, draw, shape, icon, text, mask, filter");
            await sleep(1000);
            screenshot("05_image_editor");
            assert.ok(state.icons > 0);
            assert.deepEqual(state.unresolvedIcons, [], "the icons use the sprites in the page");
            await until(() => tab()?.isDirty, 5000, "dirty after an edit");

            await vscode.commands.executeCommand("workbench.action.files.save");
            await until(() => !tab()?.isDirty, 15000, "saved");
            const saved = await imageInfo();
            assert.deepEqual([saved.width, saved.height], [48, 64]);
            assert.equal(saved.data_header.seqno, 5, "the image's data_header is kept");

            // Save As: a local JPEG
            const jpg = vscode.Uri.file(path.join(out, "vscode_image.jpg"));
            await ext.imageEditor.saveCustomDocumentAs(ext.imageEditor.editors.get(uri.toString()).document, jpg);
            const bytes = fs.readFileSync(jpg.fsPath);
            assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);

            // A change made elsewhere reloads the open editor (it has no unsaved edits)
            await ext.rt.pyodide.runPythonAsync(`
from pyri_vscode_host import bridge
import base64
await bridge.write_global_image("vscode_image", base64.b64encode(png).decode())
`);
            await until(async () => (await ed.state.test("state")).width === 64, 20000, "reloaded after the change");
            ed.panel.dispose();
            await sleep(500);

            // pyri-vision's edit dialog, from the mirrored Globals panel: VS Code's host opens this editor
            await ext.rt.pyodide.runPythonAsync(`
from pyri_vscode_host import bootstrap
from pyri.vision_browser.dialogs.image_editor_dialog import do_show_edit_image_dialog
await do_show_edit_image_dialog("vscode_image", bootstrap.core)
`);
            const ed2 = await until(() => ext.imageEditor.editors.get(uri.toString())?.state.loaded
                                         && ext.imageEditor.editors.get(uri.toString()), 30000, "opened from the dialog");
            assert.deepEqual([ed2.state.loaded.width, ed2.state.loaded.height], [64, 48]);
            ed2.panel.dispose();
        } finally {
            await ext.rt.pyodide.runPythonAsync(`
from pyri_vscode_host import bootstrap
db = bootstrap.core.device_manager.get_device_subscription("variable_storage").GetDefaultClient()
await db.async_delete_variable("globals", "vscode_image", None)
`);
        }
    });
    await check(`camera viewer (${ext.rt.cameraView} mode) shows the sim camera, and the frames update`, async () => {
        await ext.call("open_camera_viewer", "camera");
        // Added after loading: the VS Code layout opens it as a tab
        const view = await until(() => ext.panels.get("camera_viewer_camera"), 15000, "camera viewer tab");
        await until(() => view.rendered, 20000, "camera viewer rendered");
        const probe = () => view.probeCamera();
        if (ext.rt.cameraView === "mjpeg") {
            const p = await until(async () => { const r = await probe(); return r.mjpeg[0]?.width > 0 && r; }, 20000, "MJPEG image loaded");
            assert.equal(p.mjpeg.length, 1);
            assert.ok(p.mjpeg[0].src.startsWith(ext.rt.mjpeg.origin), p.mjpeg[0].src);
            assert.equal(p.islands, null);
            const stream = [...ext.rt.mjpeg.streams.values()][0];
            const f0 = stream.frames;
            await sleep(2000);
            assert.ok(stream.frames - f0 >= 4, `only ${stream.frames - f0} frames in 2 s`);
            assert.equal(stream.clients.size, 1, "the webview's <img> is the one client");
            console.log(`camera mjpeg: ${p.mjpeg[0].width} px wide, ${((stream.frames - f0) / 2).toFixed(1)} fps`);
        } else {
            const p0 = await until(async () => { const r = await probe(); const s = Object.values(r.islands ?? {})[0];
                                                 return s?.frames > 0 && s; }, 20000, "PixiJS view showing frames");
            await sleep(2000);
            const p1 = Object.values((await probe()).islands)[0];
            assert.ok(p1.frames - p0.frames >= 4, `only ${p1.frames - p0.frames} frames in 2 s`);
            assert.ok(p1.width > 0);
            console.log(`camera pixijs: ${p1.width} px wide, ${((p1.frames - p0.frames) / 2).toFixed(1)} fps`);
        }
        await sleep(500);
        screenshot(`06_camera_${ext.rt.cameraView}`);
        view.panel.dispose();
    });
    // Last: changing the configuration deactivates the sim devices (they are in "default")
    await check("configuration in the status bar, and changing it", async () => {
        await until(() => ext.configStatus.text.includes("default"), 10000, "default in the status bar");
        await vscode.commands.executeCommand("pyri.selectConfiguration", "vscode_other");
        await until(() => ext.configStatus.text.includes("vscode_other"), 10000, "vscode_other in the status bar");
        await vscode.commands.executeCommand("pyri.selectConfiguration", "default");
        await until(() => ext.configStatus.text.includes("default"), 10000, "back to default");
    });
    await check("no runtime load error", async () => assert.equal(runtimeError, null, JSON.stringify(runtimeError)));

    console.log("\n" + results.join("\n"));
    const failed = results.filter(r => r.startsWith("FAIL"));
    if (failed.length) throw new Error(`${failed.length} checks failed`);
}

module.exports = { run };
