// The camera viewers' image view in the shared runtime. The vision plugin (camera_viewer_component.py) calls
// PyriImageView.create(container) -> {showImage(bytes), destroy()}; in a browser it loads PixiJS and its
// pyri_image_view.js for it. PixiJS needs WebGL, which jsdom doesn't have, so this provides window.PyriImageView, with
// the same API, before the WebUI starts: the vision plugin then doesn't load PixiJS. Two modes (setting pyri.cameraView):
//
// - "mjpeg": create() adds an <img> streaming from a local MJPEG server (runtime/mjpeg_server.mjs); showImage()
//   publishes the frame to the stream. The DOM mirror carries the <img> to the webview.
// - "pixijs": create() adds an empty placeholder element (data-pyri-island). In the webview, media/image_islands.js
//   runs PyRI's real pyri_image_view.js (PixiJS) on the mirrored placeholder. showImage() hands the frame to the
//   host (runtime.islandFrameHandler), which sends it to the webview and resolves when the frame is shown there.
//
// Either way, showImage() resolves when the frame is out, so the plugin's camera loop is paced as in the browser.
// The normal PyRI WebUI in a browser is unaffected: it still uses pyri_image_view.js and PixiJS directly.

// With nobody watching, one frame per this long
const IDLE_FRAME_MS = 200;

export const CAMERA_VIEW_MODES = ["mjpeg", "pixijs"];

export function installImageView(runtime, mode) {
    const win = runtime.window;
    let nextIsland = 1;
    win.PyriImageView = {
        async create(container) {
            if (mode === "mjpeg") {
                const id = runtime.mjpeg.newStream();
                const img = win.document.createElement("img");
                img.className = "pyri-mjpeg-view";
                img.setAttribute("src", runtime.mjpeg.streamUrl(id));
                img.setAttribute("style", "position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain;");
                container.appendChild(img);
                return {
                    showImage: (bytes) => runtime.mjpeg.push(id, bytes),
                    destroy: () => { runtime.mjpeg.closeStream(id); img.remove(); },
                };
            }
            const id = String(nextIsland++);
            const el = win.document.createElement("div");
            el.className = "pyri-image-island";
            el.setAttribute("data-pyri-island", id);
            el.setAttribute("style", "position: absolute; inset: 0;");
            container.appendChild(el);
            return {
                async showImage(bytes) {
                    const shown = runtime.islandFrameHandler?.(id, el, Buffer.from(bytes));
                    if (shown) await shown;
                    else await new Promise(r => setTimeout(r, IDLE_FRAME_MS));
                },
                destroy: () => el.remove(),
            };
        },
    };
}
