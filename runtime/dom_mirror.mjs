// Server side of the DOM mirror: watches one subtree of the jsdom page (a panel root, or the overlays) and sends a
// snapshot plus incremental ops to a client (media/mirror_client.js), which rebuilds it in a real DOM. Client events
// come back with handleEvent and are dispatched on the jsdom node.
//
// Ops (all node references are ids the server assigns):
//   {op: "children", id, children: [ {ref: id} | serializedNode ]}  - replace a node's child list
//   {op: "attr", id, name, value}  - value null removes the attribute
//   {op: "text", id, value}        - text/comment node data
//   {op: "prop", id, name, value}  - form control state (value, checked, selectedIndex)
// A serialized node: {id, t: 1, tag, ns?, attrs: [[name, value]...], children: [...]} | {id, t: 3, v} | {id, t: 8, v}

const XHTML = "http://www.w3.org/1999/xhtml";
const FORM_PROPS = { INPUT: ["value", "checked"], TEXTAREA: ["value"], SELECT: ["value", "selectedIndex"] };

export class DomMirror {
    /**
     * @param window the jsdom window
     * @param root the subtree root (not itself mirrored: its children go in the client's container)
     * @param send function(message) to the client
     * @param exclude optional function(node) -> true to leave a child of root out (for the overlay mirror)
     */
    constructor(window, root, send, exclude = null) {
        this.window = window;
        this.root = root;
        this.send = send;
        this.exclude = exclude;
        this.ids = new WeakMap();
        this.nodes = new Map();
        this.sent = new Set();
        this.props = new Map();
        this.nextId = 1;
        this.observer = new window.MutationObserver((records) => this._onMutations(records));
        this.observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
        // Vue sets form control state as properties (v-model), which MutationObserver doesn't see: poll it
        this.propTimer = setInterval(() => this._flushProps(true), 250);
        this.snapshot();
    }

    dispose() {
        this.observer.disconnect();
        clearInterval(this.propTimer);
    }

    _id(node) {
        let id = this.ids.get(node);
        if (id === undefined) {
            id = this.nextId++;
            this.ids.set(node, id);
            this.nodes.set(id, node);
        }
        return id;
    }

    _children(node) {
        const ret = [];
        for (const c of node.childNodes) {
            if (node === this.root && this.exclude?.(c)) continue;
            if (c.nodeType === 1 && c.tagName === "SCRIPT") continue;
            ret.push(c);
        }
        return ret;
    }

    _serialize(node) {
        const id = this._id(node);
        this.sent.add(id);
        if (node.nodeType === 3 || node.nodeType === 8) return { id, t: node.nodeType, v: node.data };
        const out = { id, t: 1, tag: node.localName, attrs: [], children: [] };
        if (node.namespaceURI !== XHTML) out.ns = node.namespaceURI;
        for (const a of node.attributes) out.attrs.push([a.name, a.value]);
        for (const c of this._children(node)) {
            if (c.nodeType === 1 || c.nodeType === 3 || c.nodeType === 8) out.children.push(this._serialize(c));
        }
        return out;
    }

    _unsend(node) {
        const id = this.ids.get(node);
        if (id !== undefined) { this.sent.delete(id); this.nodes.delete(id); this.props.delete(id); this.ids.delete(node); }
        for (const c of node.childNodes) this._unsend(c);
    }

    _inTree(node) {
        if (node === this.root) return true;
        if (!this.root.contains(node)) return false;
        // Inside an excluded child of root?
        let n = node;
        while (n.parentNode !== this.root) n = n.parentNode;
        return !this.exclude?.(n);
    }

    /** Full state: the client clears its container and rebuilds */
    snapshot() {
        this.sent.clear();
        this.props.clear();
        const children = this._children(this.root).map(c => this._serialize(c));
        this.send({ type: "snapshot", rootId: this._id(this.root), children });
        this._flushProps(false);
    }

    _onMutations(records) {
        const ops = [];
        const childTargets = new Set();
        const attrs = new Map();
        const texts = new Set();
        for (const r of records) {
            if (r.type === "childList") {
                childTargets.add(r.target);
                for (const n of r.removedNodes) if (!this._inTree(n)) this._unsend(n);
            } else if (r.type === "attributes") {
                if (!attrs.has(r.target)) attrs.set(r.target, new Set());
                attrs.get(r.target).add(r.attributeName);
            } else if (r.type === "characterData") {
                texts.add(r.target);
            }
        }
        const rootId = this._id(this.root);
        for (const t of childTargets) {
            const id = this.ids.get(t);
            if (!this._inTree(t) || (t !== this.root && !this.sent.has(id))) continue;
            const children = [];
            for (const c of this._children(t)) {
                if (c.nodeType !== 1 && c.nodeType !== 3 && c.nodeType !== 8) continue;
                const cid = this.ids.get(c);
                children.push(cid !== undefined && this.sent.has(cid) ? { ref: cid } : this._serialize(c));
            }
            ops.push({ op: "children", id: t === this.root ? rootId : id, children });
        }
        for (const [t, names] of attrs) {
            const id = this.ids.get(t);
            if (!this.sent.has(id) || !this._inTree(t)) continue;
            for (const name of names) ops.push({ op: "attr", id, name, value: t.getAttribute(name) });
        }
        for (const t of texts) {
            const id = this.ids.get(t);
            if (this.sent.has(id) && this._inTree(t)) ops.push({ op: "text", id, value: t.data });
        }
        if (ops.length) this.send({ type: "ops", ops });
        this._flushProps(true);
    }

    _flushProps(onlyChanged) {
        const ops = [];
        for (const el of this.root.querySelectorAll("input, textarea, select")) {
            const id = this.ids.get(el);
            if (!this.sent.has(id)) continue;
            const last = this.props.get(id) ?? {};
            for (const name of FORM_PROPS[el.tagName] ?? []) {
                const value = el[name];
                if (!onlyChanged || last[name] !== value) ops.push({ op: "prop", id, name, value });
                last[name] = value;
            }
            this.props.set(id, last);
        }
        if (ops.length) this.send({ type: "ops", ops });
    }

    /** An event from the client: {id, type, value?, checked?, selectedIndex?, key?, code?, button?, ...modifiers} */
    handleEvent(e) {
        const node = this.nodes.get(e.id);
        if (!node || !this._inTree(node)) return;
        const w = this.window;
        // Form state first, so the handlers see the new value. Remember it, so it isn't echoed back.
        if (e.value !== undefined && "value" in node) node.value = e.value;
        if (e.checked !== undefined && "checked" in node) node.checked = e.checked;
        if (e.selectedIndex !== undefined && "selectedIndex" in node) node.selectedIndex = e.selectedIndex;
        if (FORM_PROPS[node.tagName]) {
            const last = this.props.get(e.id) ?? {};
            for (const name of FORM_PROPS[node.tagName]) last[name] = node[name];
            this.props.set(e.id, last);
        }
        const mods = { ctrlKey: !!e.ctrlKey, shiftKey: !!e.shiftKey, altKey: !!e.altKey, metaKey: !!e.metaKey };
        const bubbles = !["pointerleave", "pointerenter", "mouseleave", "mouseenter", "focus", "blur"].includes(e.type);
        let ev;
        if (e.type.startsWith("pointer")) {
            const Ctor = w.PointerEvent ?? w.MouseEvent;
            ev = new Ctor(e.type, { bubbles, cancelable: true, button: e.button ?? 0, pointerId: e.pointerId ?? 1,
                                    pointerType: e.pointerType ?? "mouse", isPrimary: true, ...mods });
        } else if (e.type.startsWith("mouse") || e.type === "click" || e.type === "dblclick" || e.type === "contextmenu") {
            ev = new w.MouseEvent(e.type, { bubbles, cancelable: true, button: e.button ?? 0, ...mods });
        } else if (e.type.startsWith("key")) {
            ev = new w.KeyboardEvent(e.type, { bubbles, cancelable: true, key: e.key, code: e.code, ...mods });
        } else if (e.type === "focus" || e.type === "blur" || e.type === "focusin" || e.type === "focusout") {
            ev = new w.FocusEvent(e.type, { bubbles });
        } else {
            ev = new w.Event(e.type, { bubbles, cancelable: true });
        }
        node.dispatchEvent(ev);
    }
}
