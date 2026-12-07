"""The WebUI's JavaScript loader (pyri.webui_browser.js_loader.JsLoader) for jsdom.

jsdom can't load ES modules, and fetching stylesheets does nothing for a page nobody sees. So:
- classic scripts are fetched and run with window.eval (same effect as a <script src> tag);
- stylesheets are not loaded in jsdom, but recorded and sent to the host, so the webviews that mirror the panels
  load them;
- module scripts are skipped (Golden Layout is the only one, and the VS Code layout replaces it).

The vision plugin doesn't load PixiJS here: the extension provides window.PyriImageView (runtime/image_view.mjs)."""

import asyncio
import js
from pyri.webui_browser.js_loader import JsLoader


class VSCodeJsLoader(JsLoader):
    def __init__(self, vscode):
        super().__init__()
        self._vscode = vscode
        self.stylesheets = []
        self.skipped = []

    async def load_js_src(self, script_url, script_type=None):
        fut = self._loading.get(script_url)
        if fut is not None:
            await asyncio.shield(fut)
            return
        fut = asyncio.get_event_loop().create_future()
        self._loading[script_url] = fut
        try:
            url = js.URL.new(script_url, js.window.location.href).href
            if script_url.endswith(".css"):
                self.stylesheets.append(url)
                self._vscode.addStylesheet(url)
            elif script_type == "module":
                self.skipped.append(url)
            else:
                res = await js.window.fetch(url)
                if not res.ok:
                    raise Exception(f"Could not load script {url}: HTTP {res.status}")
                js.window.eval(await res.text() + f"\n//# sourceURL={url}")
            fut.set_result(True)
        except BaseException as e:
            self._loading.pop(script_url, None)
            fut.set_exception(e)
            raise
        self.loaded_url.add(script_url)

    def load_js_text(self, name, script_text):
        key = "text:" + name
        if key in self.loaded_url:
            return
        js.window.eval(script_text + f"\n//# sourceURL=pyri-text:{name}")
        self.loaded_url.add(key)
