// The mjpeg camera view without VS Code: open the sim camera's viewer in the runtime, read its MJPEG stream, and
// check that the frames change when the robot moves (the overhead camera sees it).
import assert from "node:assert/strict";
import http from "node:http";
import { PyriRuntime } from "../runtime/pyri_runtime.mjs";

const rt = new PyriRuntime(process.argv[2] ?? "http://localhost:8000/", { cameraView: "mjpeg" });
await rt.start();
await rt.waitLoaded();
const b = rt.pyodide.pyimport("pyri_vscode_host.bridge");
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

await b.open_camera_viewer("camera");
let img;
for (let i = 0; i < 50 && !img; i++) {
    img = rt.panelRoot("camera_viewer_camera")?.querySelector("img.pyri-mjpeg-view");
    await sleep(100);
}
assert.ok(img, "the viewer's <img>");
const src = img.getAttribute("src");
console.log(`ok: viewer <img src="${src}">, no canvas: ${!rt.panelRoot("camera_viewer_camera").querySelector("canvas")}`);

// Read the stream for 3 s: count the parts, check they're JPEGs
const parts = await new Promise((resolve, reject) => {
    const req = http.get(src, (res) => {
        assert.match(res.headers["content-type"], /^multipart\/x-mixed-replace; boundary=pyriframe/);
        let buf = Buffer.alloc(0);
        const frames = [];
        res.on("data", (d) => {
            buf = Buffer.concat([buf, d]);
            for (;;) {
                const head = buf.indexOf("\r\n\r\n");
                if (head < 0) break;
                const len = Number(/Content-Length: (\d+)/.exec(buf.subarray(0, head).toString())?.[1]);
                if (buf.length < head + 4 + len + 2) break;
                frames.push(buf.subarray(head + 4, head + 4 + len));
                buf = buf.subarray(head + 4 + len + 2);
            }
        });
        setTimeout(() => { req.destroy(); resolve(frames); }, 3000);
    });
    req.on("error", reject);
});
assert.ok(parts.length >= 3, `only ${parts.length} frames in 3 s`);
for (const f of parts) assert.ok(f[0] === 0xff && f[1] === 0xd8, "JPEG");
console.log(`ok: stream: ${parts.length} JPEG frames in 3 s (${(parts.length / 3).toFixed(1)} fps), ${parts[0].length} bytes each`);

// Move the robot between two poses: the latest frame changes
const frameUrl = src.replace("/stream/", "/frame/").replace(".mjpg", "");
const frame = async () => Buffer.from(await (await fetch(frameUrl)).arrayBuffer());
const pose = (j1) => `def cam_pose_${j1}():\n    robot_movej(geometry_degrees_to_radians([${j1}, -80, 80, -90, -80, 15]), 100, True)\n`;
for (const j1 of [10, 60]) {
    try { await b.new_procedure(`cam_pose_${j1}`, "pyri"); } catch (e) { /* left from a previous run */ }
    await b.set_procedure(`cam_pose_${j1}`, pose(j1));
}
const moves = [];
for (const j1 of [10, 60]) {
    const r = JSON.parse(await b.run_procedure(`cam_pose_${j1}`));
    assert.ok(r.ok, JSON.stringify(r));
    await sleep(1500);
    moves.push(await frame());
}
assert.ok(!moves[0].equals(moves[1]), "the frame didn't change when the robot moved");
console.log(`ok: frames differ after moving the robot (${moves[0].length} vs ${moves[1].length} bytes)`);
for (const j1 of [10, 60]) await b.delete_procedure(`cam_pose_${j1}`);
console.log("CAMERA MJPEG PASSED");
process.exit(0);
