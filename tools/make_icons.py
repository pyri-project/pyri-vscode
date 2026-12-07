# Usage: python3 tools/make_icons.py <pyri-webui-server>/src/pyri/webui_server/webui_static/pyri_logo_web.svg media
# (media/pyri_logo.png, the extension icon, is the same directory's pyri_logo_web.png fitted into 256x256 on white.)
# Make the extension's icons from PyRI's logo (pyri-webui-server webui_static/pyri_logo_web.svg): the moth without the
# "PyRI" text, in color (panel tabs), and as a one-color shape (activity bar, which uses icons as masks)
import copy, re, sys
import xml.etree.ElementTree as ET

SVG = "http://www.w3.org/2000/svg"
ET.register_namespace("", SVG)
src, out_dir = sys.argv[1], sys.argv[2]
root = ET.parse(src).getroot()
layer = root.find(f"{{{SVG}}}g")
moth = copy.deepcopy(layer.find(f"{{{SVG}}}g"))  # g953: wings, body, antennae, spots
for e in moth.iter():
    for k in [k for k in e.attrib if k.startswith("{")]:
        del e.attrib[k]  # inkscape:/sodipodi: attributes
# Moth bounds in the logo's user units (from the rendered logo), squared up around its center
VIEWBOX = "2.5 -15 100 100"
inner = f'<g transform="{layer.get("transform")}">{ET.tostring(moth, encoding="unicode")}</g>'
inner = re.sub(r' xmlns(:\w+)?="[^"]*"', "", inner)
head = '<?xml version="1.0" encoding="UTF-8"?>\n<!-- The moth from the PyRI logo (pyri-webui-server webui_static/pyri_logo_web.svg) -->\n'
open(f"{out_dir}/pyri_moth.svg", "w").write(
    head + f'<svg xmlns="{SVG}" viewBox="{VIEWBOX}" width="100" height="100">{inner}</svg>\n'
)

# One color: the moth as a mask. Fills white, outlines black (gaps between wings and body), spots as black rings.
mono = copy.deepcopy(moth)
for e in mono.iter():
    st = e.get("style")
    if not st:
        continue
    fill = re.search(r"fill:([^;]+)", st).group(1)
    stroked = re.search(r"stroke:#000000", st) is not None
    new_fill = "#000" if fill == "#ffffff" else ("#fff" if fill != "none" else "none")
    e.set("style", f"fill:{new_fill};stroke:{'#000' if stroked else 'none'};stroke-width:2.2")
inner_m = f'<g transform="{layer.get("transform")}">{ET.tostring(mono, encoding="unicode")}</g>'
inner_m = re.sub(r' xmlns(:\w+)?="[^"]*"', "", inner_m)
vb = [float(v) for v in VIEWBOX.split()]
open(f"{out_dir}/pyri.svg", "w").write(
    head + f'<svg xmlns="{SVG}" viewBox="{VIEWBOX}" width="24" height="24"><mask id="m" maskUnits="userSpaceOnUse" '
    f'x="{vb[0]}" y="{vb[1]}" width="{vb[2]}" height="{vb[3]}">{inner_m}</mask>'
    f'<rect x="{vb[0]}" y="{vb[1]}" width="{vb[2]}" height="{vb[3]}" fill="currentColor" mask="url(#m)"/></svg>\n'
)
