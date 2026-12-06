// Webview side of the "pixijs" camera view mode (runtime/image_view.mjs): PyRI's own image view
// (pyri_image_view.js, PixiJS), run here on the mirrored placeholder elements (data-pyri-island). Frames come from
// the host; each is acknowledged once PyriImageView.showImage has shown it, which paces the camera loop in the
// runtime. Needs window.PyriImageView (PixiJS + pyri_image_view.js loaded first).
(function () {
    class PyriImageIslands {
        constructor(container) {
            this.views = new Map(); // island id -> Promise<PyriImageView>
            this.elements = new Map(); // island id -> element
            new MutationObserver(() => this._scan()).observe(container, { childList: true, subtree: true });
            this.container = container;
            this._scan();
        }

        _scan() {
            const present = new Set();
            for (const el of this.container.querySelectorAll("[data-pyri-island]")) {
                const id = el.getAttribute("data-pyri-island");
                present.add(id);
                // A new element for the same island (the mirror rebuilt it): start over on it
                if (this.elements.get(id) !== el) {
                    this._destroy(id);
                    this.elements.set(id, el);
                    this.views.set(id, PyriImageView.create(el));
                }
            }
            for (const id of [...this.elements.keys()]) if (!present.has(id)) this._destroy(id);
        }

        _destroy(id) {
            const view = this.views.get(id);
            this.views.delete(id);
            this.elements.delete(id);
            view?.then(v => v.destroy(), () => {});
        }

        /** Show a frame (Uint8Array). Resolves when it's shown, or at once if the island isn't here. */
        async showFrame(id, bytes) {
            const view = this.views.get(id);
            if (!view) return false;
            await (await view).showImage(bytes);
            return true;
        }

        /** For the tests: frames shown per island */
        stats() {
            const out = {};
            for (const [id, el] of this.elements) out[id] = { frames: el.pyriImageView?.frames ?? 0,
                                                            width: el.pyriImageView?.imageWidth ?? 0 };
            return out;
        }
    }
    window.PyriImageIslands = PyriImageIslands;
})();
