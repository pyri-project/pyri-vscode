// A small MJPEG server for the camera viewers' "mjpeg" mode (runtime/image_view.mjs): the PyriImageView stand-in
// shows an <img> streaming from this server. The DOM mirror carries the <img> to the webview like any other element,
// and the webview's browser plays the stream.
//
// GET /stream/<id>.mjpg  multipart/x-mixed-replace stream of the frames (starts with the latest frame)
// GET /frame/<id>        the latest frame
// Listens on 127.0.0.1 only, on a free port.
import http from "node:http";

const BOUNDARY = "pyriframe";
// With nobody watching, PyriImageView.showImage still paces the camera loop: one frame per this long
const IDLE_FRAME_MS = 200;
// A client that doesn't take a frame in this long is skipped for that frame
const DRAIN_TIMEOUT_MS = 1000;

const mimeType = (b) => (b[0] === 0x89 && b[1] === 0x50 ? "image/png" : "image/jpeg");

export class MjpegServer {
    constructor() {
        this.streams = new Map(); // id -> {latest, mime, clients: Set<res>, frames}
        this.nextId = 1;
        this.server = http.createServer((req, res) => this._handle(req, res));
    }

    async start() {
        await new Promise((resolve, reject) => {
            this.server.once("error", reject);
            this.server.listen(0, "127.0.0.1", resolve);
        });
        this.port = this.server.address().port;
        this.origin = `http://127.0.0.1:${this.port}`;
        return this;
    }

    close() {
        for (const s of this.streams.values()) for (const res of s.clients) res.destroy();
        this.server.close();
    }

    newStream() {
        const id = String(this.nextId++);
        this.streams.set(id, { latest: null, mime: "image/jpeg", clients: new Set(), frames: 0 });
        return id;
    }

    streamUrl(id) { return `${this.origin}/stream/${id}.mjpg`; }

    closeStream(id) {
        const s = this.streams.get(id);
        if (!s) return;
        for (const res of s.clients) res.end();
        this.streams.delete(id);
    }

    /** Publish a frame (JPEG or PNG bytes). Resolves when the watching clients have taken it. */
    async push(id, bytes) {
        const s = this.streams.get(id);
        if (!s) return;
        const frame = Buffer.from(bytes);
        s.latest = frame;
        s.mime = mimeType(frame);
        s.frames++;
        if (s.clients.size === 0) {
            await new Promise(r => setTimeout(r, IDLE_FRAME_MS));
            return;
        }
        await Promise.all([...s.clients].map(res => this._write(res, frame, s.mime)));
    }

    _write(res, frame, mime) {
        const head = `--${BOUNDARY}\r\nContent-Type: ${mime}\r\nContent-Length: ${frame.length}\r\n\r\n`;
        res.write(head);
        const ok = res.write(frame);
        res.write("\r\n");
        if (ok) return Promise.resolve();
        return new Promise((resolve) => {
            const t = setTimeout(resolve, DRAIN_TIMEOUT_MS);
            res.once("drain", () => { clearTimeout(t); resolve(); });
            res.once("close", () => { clearTimeout(t); resolve(); });
        });
    }

    _handle(req, res) {
        const m = req.url.match(/^\/(stream|frame)\/([0-9]+)(?:\.mjpg)?(?:\?.*)?$/);
        const s = m && this.streams.get(m[2]);
        if (!s || req.method !== "GET") {
            res.writeHead(404, { "content-type": "text/plain" });
            res.end("not found");
            return;
        }
        if (m[1] === "frame") {
            if (!s.latest) { res.writeHead(204); res.end(); return; }
            res.writeHead(200, { "content-type": s.mime, "cache-control": "no-store" });
            res.end(s.latest);
            return;
        }
        res.writeHead(200, {
            "content-type": `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
            "cache-control": "no-store", "connection": "close", "x-content-type-options": "nosniff",
        });
        res.socket?.setNoDelay(true);
        s.clients.add(res);
        req.on("close", () => s.clients.delete(res));
        if (s.latest) this._write(res, s.latest, s.mime);
    }
}
