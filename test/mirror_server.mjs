// Step 4 harness: the shared runtime plus a small HTTP/WebSocket server that mirrors each panel to a browser page,
// /panel/<panel_id>. Lets the mirror be tested in a real browser (Playwright) before VS Code.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { PyriRuntime } from "../runtime/pyri_runtime.mjs";
import { DomMirror } from "../runtime/dom_mirror.mjs";
import { inlineStylesheets } from "../runtime/stylesheets.mjs";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const port = Number(process.env.MIRROR_PORT ?? 8100);
const rt = new PyriRuntime(process.argv[2] ?? "http://localhost:8000/");
rt.on("console", (level, text) => { if (level === "error" || text.startsWith("[runtime")) console.log(`${level}: ${text}`); });
await rt.start();
await rt.waitLoaded();

const css = await inlineStylesheets(rt.stylesheets);
const page = (panelId) => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>PyRI ${panelId}</title>
<style>${css}</style>
<style>html, body { height: 100%; margin: 0 } #mirror { height: 100%; position: relative; overflow: auto }</style>
<script src="/mirror_client.js"></script></head>
<body><div id="mirror" class="pyri-vscode-panel"></div><script>
const ws = new WebSocket("ws://" + location.host + "/ws?panel=${encodeURIComponent(panelId)}");
const client = new PyriMirrorClient(document.getElementById("mirror"), (m) => ws.send(JSON.stringify(m)));
ws.onmessage = (e) => { client.handle(JSON.parse(e.data)); document.body.dataset.mirrorReady = "1"; };
</script></body></html>`;

const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/mirror_client.js") {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end(fs.readFileSync(path.join(repo, "media", "mirror_client.js")));
    } else if (url.pathname.startsWith("/panel/")) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(page(decodeURIComponent(url.pathname.slice(7))));
    } else {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end([...rt.panels.keys()].join("\n"));
    }
});
const wss = new WebSocketServer({ server, path: "/ws" });
wss.on("connection", (ws, req) => {
    const panelId = new URL(req.url, "http://localhost").searchParams.get("panel");
    const root = rt.panelRoot(panelId);
    if (!root) { ws.close(); return; }
    const mirror = new DomMirror(rt.window, root, (m) => ws.send(JSON.stringify(m)));
    ws.on("message", (data) => mirror.handleEvent(JSON.parse(data)));
    ws.on("close", () => mirror.dispose());
});
server.listen(port, () => console.log(`MIRROR SERVER READY on :${port}`));
