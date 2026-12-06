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
const b = rt.pyodide.pyimport("pyri_vscode_shims.bridge");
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

await b.copy_procedure(name, name + "_copy");
await b.delete_procedure(name);
await b.delete_procedure(name + "_copy");
procs = await call("list_procedures");
assert.ok(!procs.some(p => p.name.startsWith(name)));
check("copy/delete_procedure");

let globals = await call("list_globals");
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
