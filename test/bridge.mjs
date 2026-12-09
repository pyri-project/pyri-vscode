// Step 3 check: the bridge API against the stack (the calls the VS Code views will make)
import assert from "node:assert/strict";
import { PyriRuntime } from "../runtime/pyri_runtime.mjs";

const rt = new PyriRuntime(process.argv[2] ?? "http://localhost:8000/");
const output = [];
rt.on("output", (lines) => output.push(...lines));
const errors = [];
rt.on("console", (level, text) => { if (level === "error") errors.push(text); });
await rt.start();
await rt.waitLoaded();
const b = rt.pyodide.pyimport("pyri_vscode_host.bridge");
const call = async (fn, ...args) => { const r = await b[fn](...args); return r === undefined ? r : JSON.parse(r); };
const check = (name) => console.log(`ok: ${name}`);

await b.hook_output();
// The stack keeps its state between runs (the VS Code suite edits greeting): start from podman/stack.py's value
await b.set_global("greeting", JSON.stringify("hello"));

let procs = await call("list_procedures");
assert.ok(procs.some(p => p.name === "hello_vscode" && p.kind === "pyri"), JSON.stringify(procs));
check("list_procedures");

const name = `bridge_test_${Date.now() % 100000}`;
await b.new_procedure(name, "pyri");
assert.equal(await call("get_procedure", name), `def ${name}():\n    pass\n`);
await b.set_procedure(name, `def ${name}():\n    print("bridge says hi")\n`);
assert.match(await call("get_procedure", name), /bridge says hi/);
check("new/get/set_procedure");

const run = await call("run_procedure", name);
assert.ok(run.ok, JSON.stringify(run));
assert.deepEqual(run.printed, ["bridge says hi"]);
check("run_procedure");

// read_variable: the value and its updated_on, which every edit moves forward (the pyri: files' mtime)
const r1 = await call("read_variable", "procedure", name);
assert.match(r1.value, /bridge says hi/);
assert.ok(r1.updated_on > 1.7e12, JSON.stringify(r1));
await b.set_procedure(name, `def ${name}():\n    print("bridge says hi again")\n`);
const r2 = await call("read_variable", "procedure", name);
assert.ok(r2.updated_on > r1.updated_on, `${r2.updated_on} <= ${r1.updated_on}`);
check("read_variable");

// watch_variable_changes: a reset when it starts, then the changes, with updated_on matching read_variable
const messages = [];
rt.on("variableChanges", (m) => messages.push(m));
b.watch_variable_changes();
const waitFor = async (fn, what) => {
    for (let end = Date.now() + 15000; Date.now() < end; await new Promise(r => setTimeout(r, 100))) {
        const v = fn();
        if (v) return v;
    }
    throw new Error(`Timed out: ${what}`);
};
await waitFor(() => messages.some(m => m.reset), "the first reset");
await b.set_procedure(name, `def ${name}():\n    print("changed")\n`);
const change = await waitFor(() => messages.flatMap(m => m.changes ?? []).find(c => c.name === name && c.type === "value"),
                             "the value change");
assert.equal(change.device, "procedure");
assert.deepEqual(change.tags, ["procedure:pyri"]);
assert.equal(change.updated_on, (await call("read_variable", "procedure", name)).updated_on);
check("watch_variable_changes");

// A rename (rename_variable, a renamed change) reaches the extension as the old name deleted and the new one added
await rt.pyodide.runPythonAsync(`
from pyri_vscode_host import bridge
db = await bridge._client("variable_storage")
await db.async_rename_variable("procedure", "${name}", "${name}_renamed", None)
`);
const renamed = await waitFor(() => {
    const cs = messages.flatMap(m => m.changes ?? []);
    const del = cs.find(c => c.name === name && c.type === "deleted");
    const add = cs.find(c => c.name === name + "_renamed" && c.type === "added");
    return del && add ? [del, add] : null;
}, "the rename's deleted and added changes");
assert.deepEqual(renamed.map(c => c.device), ["procedure", "procedure"]);
assert.ok(!messages.flatMap(m => m.changes ?? []).some(c => c.type === "renamed"));
await rt.pyodide.runPythonAsync(`
await db.async_rename_variable("procedure", "${name}_renamed", "${name}", None)
`);
messages.length = 0;
check("rename");

await b.copy_procedure(name, name + "_copy");
await b.delete_procedure(name);
await b.delete_procedure(name + "_copy");
procs = await call("list_procedures");
assert.ok(!procs.some(p => p.name.startsWith(name)));
await waitFor(() => messages.flatMap(m => m.changes ?? []).some(c => c.name === name && c.type === "deleted"),
              "the deleted change");
check("copy/delete_procedure");

let globals = (await call("list_globals")).filter(g => g.type === "global");
assert.deepEqual(globals.find(g => g.name === "greeting")?.value, "hello", JSON.stringify(globals));
await b.set_global("greeting", JSON.stringify("hi from VS Code"));
assert.equal((await call("get_global", "greeting")).value, "hi from VS Code");
await b.set_global("greeting", JSON.stringify("hello"));
check("list/get/set_global");

// The update loop fills the devices states every 0.1 s
let devs;
for (let i = 0; i < 50; i++) { devs = await call("devices"); if (devs.connected && devs.devices.length) break;
                               await new Promise(r => setTimeout(r, 200)); }
const robot = devs.devices.find(d => d.name === "robot");
assert.equal(robot?.status, "ready", JSON.stringify(devs));
check(`devices (robot: ${robot.device}, ${robot.status}, flags "${robot.flags}")`);

// The sandbox output (from the Output panel's subscription) reaches the host. The panel subscribes a few seconds
// after loading, and only gets output printed after that: run hello_vscode until its line arrives.
let found = false;
for (let i = 0; i < 20 && !found; i++) {
    await call("run_procedure", "hello_vscode");
    await new Promise(r => setTimeout(r, 1000));
    found = output.some(([l]) => l.includes("Hello from PyRI"));
}
assert.ok(found, JSON.stringify(output.slice(-10)) + "\n" + errors.join("\n"));
check(`output hook (${output.length} lines)`);

console.log("BRIDGE PASSED");
process.exit(0);
