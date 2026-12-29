"""Generate the Keynest app icon from the same determined-nut mascot as the UI.

The geometry mirrors the `i-nut` SVG symbol in ui/index.html (viewBox 64x64):
a hazelnut/acorn character with resolute brows and a lock carved on its belly.
"""
import math
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "icons"
OUT.mkdir(exist_ok=True)

# Draw at 2x the 1024 master so curves and strokes stay smooth when downsampled.
MASTER = 1024
SS = 2
SIZE = MASTER * SS
UNIT = 24.0 * SS / 2  # 24 px per viewBox unit at 2x (logo height ~59 units)
OX, OY = SIZE / 2 - 32 * UNIT, SIZE / 2 - 33 * UNIT


def pt(x, y):
    return (OX + x * UNIT, OY + y * UNIT)


def cubic(p0, p1, p2, p3, steps=48):
    pts = []
    for i in range(steps + 1):
        t = i / steps
        mt = 1 - t
        x = mt ** 3 * p0[0] + 3 * mt * mt * t * p1[0] + 3 * mt * t * t * p2[0] + t ** 3 * p3[0]
        y = mt ** 3 * p0[1] + 3 * mt * mt * t * p1[1] + 3 * mt * t * t * p2[1] + t ** 3 * p3[1]
        pts.append((x, y))
    return pts


def chain(start, segments):
    pts = [start]
    for c1, c2, end in segments:
        pts.extend(cubic(pts[-1], c1, c2, end)[1:])
    return pts


def line(draw, pts, color, width):
    w = max(2, int(round(width * UNIT)))
    draw.line([pt(*p) for p in pts], fill=color, width=w, joint="curve")
    r = w / 2
    for x, y in (pts[0], pts[-1]):
        cx, cy = pt(x, y)
        draw.ellipse((cx - r, cy - r, cx + r, cy + r), fill=color)


def fill_polygon(draw, pts, color):
    draw.polygon([pt(*p) for p in pts], fill=color)


INK = "#173236"
BODY = "#F2D096"
CAP = "#C48652"
HATCH = "#A36B41"
DARK_BG = "#173C3C"
GREEN_BG = "#206E61"
GREEN_LINE = "#45988A"

im = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
d = ImageDraw.Draw(im)
d.rounded_rectangle((46 * SS, 46 * SS, 978 * SS, 978 * SS), radius=242 * SS, fill=DARK_BG)
d.rounded_rectangle((72 * SS, 72 * SS, 952 * SS, 952 * SS), radius=220 * SS, fill=GREEN_BG, outline=GREEN_LINE, width=8 * SS)
# Quiet corner light to echo the app's calm paper-and-pine surfaces.
d.ellipse((150 * SS, 126 * SS, 740 * SS, 716 * SS), fill="#237566")

# Stem (behind the cap)
line(d, cubic((36.2, 6.2), (37.6, 8), (38.8, 9.8), (39.4, 12)), INK, 3)

# Acorn cap
cap_pts = chain((10.5, 22.5), [
    ((11.5, 13), (18, 7.5), (32, 7.5)),
    ((46, 7.5), (52.5, 13), (53.5, 22.5)),
    ((44, 26), (20, 26), (10.5, 22.5)),
])
fill_polygon(d, cap_pts, CAP)
line(d, cap_pts, INK, 2.2)
line(d, cubic((20, 12.8), (23.8, 16), (26.8, 19.6), (28.6, 24.2)), HATCH, 1.55)
line(d, [(32, 9.6), (32, 24.6)], HATCH, 1.55)
line(d, cubic((44, 12.8), (40.2, 16), (37.2, 19.6), (35.4, 24.2)), HATCH, 1.55)

# Nut body
body_pts = chain((16.5, 21.5), [
    ((12, 31), (13.8, 44.5), (24.8, 54.2)),
    ((27.8, 56.8), (30.1, 58.4), (32, 59.2)),
    ((33.9, 58.4), (36.2, 56.8), (39.2, 54.2)),
    ((50.2, 44.5), (52, 31), (47.5, 21.5)),
    ((38.5, 25), (25.5, 25), (16.5, 21.5)),
])
fill_polygon(d, body_pts, BODY)
line(d, body_pts, INK, 2.3)

# Resolute face: slanted brows, focused eyes, firm mouth.
line(d, [(22.2, 30.4), (29.2, 33)], INK, 2.4)
line(d, [(41.8, 30.4), (34.8, 33)], INK, 2.4)
for cx, cy in ((26.4, 35.5), (37.6, 35.5)):
    x, y = pt(cx, cy)
    r = 2.3 * UNIT
    d.ellipse((x - r, y - r, x + r, y + r), fill=INK)
line(d, cubic((27.6, 41), (30.2, 40.1), (33.8, 40.1), (36.4, 41)), INK, 2.2)

# Lock carved on the belly: two straight legs with a semicircular shackle.
shackle = [(28.6, 48.1), (28.6, 47.2)]
for i in range(25):
    a = math.pi * (1 - i / 24)
    shackle.append((32 + 3.4 * math.cos(a), 47.2 - 3.4 * math.sin(a)))
shackle += [(35.4, 47.2), (35.4, 48.1)]
line(d, shackle, INK, 2.2)
x0, y0 = pt(26.6, 48)
x1, y1 = pt(37.4, 55)
d.rounded_rectangle((x0, y0, x1, y1), radius=2 * UNIT, fill=INK)
cx, cy = pt(32, 50.7)
r = 1.15 * UNIT
d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=BODY)
line(d, [(32, 51.2), (32, 53.2)], BODY, 1.35)

# Downsample and export.
final = im.resize((MASTER, MASTER), Image.Resampling.LANCZOS)
final.resize((512, 512), Image.Resampling.LANCZOS).save(OUT / "128x128@2x.png")
final.resize((256, 256), Image.Resampling.LANCZOS).save(OUT / "icon.png")
final.resize((128, 128), Image.Resampling.LANCZOS).save(OUT / "128x128.png")
final.resize((32, 32), Image.Resampling.LANCZOS).save(OUT / "32x32.png")
final.save(OUT / "icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
print("Icons written to", OUT)
