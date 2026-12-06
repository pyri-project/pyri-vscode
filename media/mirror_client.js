// Client side of the DOM mirror (runtime/dom_mirror.mjs): rebuilds a jsdom subtree in a real DOM and sends user
// events back. Plain script, no build: used by the VS Code webviews and by the browser test page.
(function () {
    const EVENTS = ["click", "dblclick", "contextmenu", "pointerdown", "pointerup", "pointercancel", "pointerleave",
                    "input", "change", "keydown", "keyup", "submit", "focusin", "focusout"];

    class PyriMirrorClient {
        /** baseUrl: relative src/href attributes (images in the panels) resolve against the PyRI WebUI server */
        constructor(container, send, baseUrl = null) {
            this.container = container;
            this.baseUrl = baseUrl;
            this.send = send;
            this.nodes = new Map();
            this.rootId = null;
            for (const type of EVENTS) container.addEventListener(type, (ev) => this._onEvent(ev), true);
        }

        _build(s) {
            let node;
            if (s.t === 3) node = document.createTextNode(s.v);
            else if (s.t === 8) node = document.createComment(s.v);
            else {
                node = s.ns ? document.createElementNS(s.ns, s.tag) : document.createElement(s.tag);
                for (const [k, v] of s.attrs) this._setAttr(node, k, v);
                for (const c of s.children) node.appendChild(this._build(c));
            }
            node.__pyriId = s.id;
            this.nodes.set(s.id, node);
            return node;
        }

        _setAttr(node, name, value) {
            if (this.baseUrl && (name === "src" || (name === "href" && node.localName !== "a")) && value &&
                !/^(data:|blob:|#|javascript:)/i.test(value)) {
                try { value = new URL(value, this.baseUrl).href; } catch (e) { }
            }
            try { node.setAttribute(name, value); } catch (e) { /* names like @click from HTML strings */ }
        }

        _forget(node) {
            if (node.__pyriId !== undefined) this.nodes.delete(node.__pyriId);
            for (const c of node.childNodes) this._forget(c);
        }

        handle(msg) {
            if (msg.type === "snapshot") {
                for (const c of [...this.container.childNodes]) this._forget(c);
                this.container.replaceChildren(...msg.children.map(c => this._build(c)));
                this.rootId = msg.rootId;
                this.nodes.set(msg.rootId, this.container);
            } else if (msg.type === "ops") {
                for (const op of msg.ops) this._apply(op);
            }
        }

        _apply(op) {
            const node = this.nodes.get(op.id);
            if (!node) return;
            if (op.op === "children") {
                const children = op.children.map(c => c.ref !== undefined ? this.nodes.get(c.ref) : this._build(c))
                    .filter(Boolean);
                const keep = new Set(children);
                for (const c of [...node.childNodes]) {
                    if (!keep.has(c)) { node.removeChild(c); if (!c.isConnected) this._forget(c); }
                }
                children.forEach((c, i) => { if (node.childNodes[i] !== c) node.insertBefore(c, node.childNodes[i] ?? null); });
            } else if (op.op === "attr") {
                if (op.value === null) node.removeAttribute(op.name); else this._setAttr(node, op.name, op.value);
            } else if (op.op === "text") {
                node.data = op.value;
            } else if (op.op === "prop") {
                // Don't fight the user while they type in this control
                if (document.activeElement === node && (op.name === "value" || op.name === "selectedIndex")) return;
                node[op.name] = op.value;
            }
        }

        _onEvent(ev) {
            let n = ev.target;
            if (ev.type === "pointerleave" && n !== this.container && n.__pyriId === undefined) return;
            while (n && n !== this.container && n.__pyriId === undefined) n = n.parentNode;
            if (!n || n === this.container) {
                if (ev.type !== "pointerleave" || ev.target !== this.container) return;
                n = this.container;
            }
            // No navigation in the mirror: links are handled by the runtime
            if (ev.type === "submit" || (ev.type === "click" && ev.target.closest?.("a[href]"))) ev.preventDefault();
            if (ev.type === "pointerdown" && ev.target.setPointerCapture) {
                // Keep getting pointerup when the pointer leaves the button (as the real page would)
                try { ev.target.setPointerCapture(ev.pointerId); } catch (e) { }
            }
            const msg = { id: n === this.container ? this.rootId : n.__pyriId, type: ev.type,
                          ctrlKey: ev.ctrlKey, shiftKey: ev.shiftKey, altKey: ev.altKey, metaKey: ev.metaKey };
            const t = ev.target;
            if (["input", "change", "keyup", "keydown"].includes(ev.type) && t.__pyriId !== undefined) {
                msg.id = t.__pyriId;
                if ("value" in t) msg.value = t.value;
                if (t.type === "checkbox" || t.type === "radio") msg.checked = t.checked;
                if (t.tagName === "SELECT") msg.selectedIndex = t.selectedIndex;
            }
            if (ev.key !== undefined) { msg.key = ev.key; msg.code = ev.code; }
            if (ev.button !== undefined) msg.button = ev.button;
            if (ev.pointerId !== undefined) { msg.pointerId = ev.pointerId; msg.pointerType = ev.pointerType; }
            this.send(msg);
        }
    }
    window.PyriMirrorClient = PyriMirrorClient;
})();
