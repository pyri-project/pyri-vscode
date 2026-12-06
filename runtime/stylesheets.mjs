// The stylesheets the PyRI WebUI loads, made self-contained for the mirror pages and VS Code webviews. Those pages
// have another origin than pyri-webui-server, and browsers don't load cross-origin fonts without CORS headers. So
// woff2 fonts and images become data: URIs, and the other font formats (eot, woff, ttf, svg; woff2 comes first in
// the src lists, and every browser VS Code uses supports it) become empty data: URIs.
const cache = new Map();

const MIME = { woff2: "font/woff2", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
               svg: "image/svg+xml", webp: "image/webp" };
const SKIP_FONTS = new Set(["eot", "woff", "ttf", "otf"]);

async function inlineOne(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Could not get stylesheet ${url}: HTTP ${res.status}`);
    let css = await res.text();
    const refs = new Map();
    for (const m of css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) {
        const ref = m[2];
        if (ref.startsWith("data:") || ref.startsWith("#")) continue;
        refs.set(m[0], ref);
    }
    for (const [match, ref] of refs) {
        const abs = new URL(ref, url);
        const ext = abs.pathname.split(".").pop().toLowerCase();
        let replacement = "url(data:,)";
        const isFontSvg = ext === "svg" && /webfonts|fonts\//.test(abs.pathname);
        if (!SKIP_FONTS.has(ext) && !isFontSvg && MIME[ext]) {
            const r = await fetch(abs);
            if (r.ok) {
                const b64 = Buffer.from(await r.arrayBuffer()).toString("base64");
                replacement = `url(data:${MIME[ext]};base64,${b64})`;
            }
        }
        css = css.split(match).join(replacement);
    }
    return `/* ${url} */\n${css}`;
}

/** The CSS text of the stylesheets, in order, self-contained */
export async function inlineStylesheets(urls) {
    const out = [];
    for (const url of urls) {
        if (!cache.has(url)) cache.set(url, inlineOne(url).catch(e => `/* ${e.message} */`));
        out.push(await cache.get(url));
    }
    return out.join("\n");
}
