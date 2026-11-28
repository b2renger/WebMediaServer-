"""Draws the application icon and writes every size the desktop app and the web pages need.

    python3 desktop/icon/make_icon.py        (needs numpy and Pillow)

The picture: one colourful image seen through five screens of different shapes, on a dark tile.
"""
import os
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, '..', '..'))
S = 2048                                    # working size, twice the largest icon


def picture(n):
    """The image the screens look at: a colour wheel bent by a diagonal drift."""
    y, x = np.mgrid[0:n, 0:n].astype(np.float64) / n
    angle = np.arctan2(y - 0.47, x - 0.40) / (2 * np.pi) + 0.5
    t = (angle + 0.12 * (x + y) + 0.30) % 1.0
    stops = np.array([
        (0.00, (43, 212, 192)),   # teal
        (0.20, (56, 189, 248)),   # sky
        (0.42, (124, 92, 255)),   # violet
        (0.62, (255, 122, 200)),  # pink
        (0.82, (255, 179, 71)),   # orange
        (1.00, (43, 212, 192)),
    ], dtype=object)
    pos = np.array([s[0] for s in stops], dtype=np.float64)
    out = np.zeros((n, n, 3))
    for c in range(3):
        out[..., c] = np.interp(t, pos, np.array([s[1][c] for s in stops], dtype=np.float64))
    light = 1.08 - 0.22 * np.hypot(x - 0.3, y - 0.25)          # a little brighter towards the top left
    return np.clip(out * light[..., None], 0, 255)


def mask(n, boxes, radius):
    m = Image.new('L', (n, n), 0)
    d = ImageDraw.Draw(m)
    for (x0, y0, x1, y1) in boxes:
        d.rounded_rectangle([x0, y0, x1, y1], radius=radius, fill=255)
    return np.asarray(m, dtype=np.float64) / 255


def tile(n, inset, corner):
    """inset: empty margin around the tile, as a fraction of n; corner: its radius, same unit."""
    a, b = inset * n, (1 - inset) * n
    side = b - a
    y = np.mgrid[0:n, 0:n][0].astype(np.float64) / n
    base = np.zeros((n, n, 3))
    for c, (top, bottom) in enumerate(zip((30, 33, 40), (15, 17, 21))):
        base[..., c] = top + (bottom - top) * y
    pic = picture(n)
    img = base * 0.90 + pic * 0.10                              # the whole image, barely visible, behind everything

    # five screens, in fractions of the tile: (x0, y0, x1, y1)
    screens = [(0.130, 0.150, 0.365, 0.610),    # phone, upright
               (0.425, 0.130, 0.870, 0.435),    # tablet, landscape
               (0.425, 0.495, 0.615, 0.870),    # phone, upright
               (0.675, 0.495, 0.870, 0.690),    # small screen
               (0.130, 0.670, 0.365, 0.870)]    # small landscape screen
    px = [tuple(a + v * side for v in s) for s in screens]
    rim = 0.011 * side
    body = mask(n, [(x0 - rim, y0 - rim, x1 + rim, y1 + rim) for (x0, y0, x1, y1) in px], 0.040 * side)
    glass = mask(n, px, 0.030 * side)
    shadow = np.asarray(Image.fromarray((body * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(0.02 * side)), dtype=np.float64) / 255
    shadow = np.roll(shadow, int(0.012 * side), axis=0)
    img = img * (1 - 0.45 * shadow[..., None])                  # soft shadow under the devices
    img = img * (1 - body[..., None]) + np.array([52, 57, 68]) * body[..., None]      # device bodies
    img = img * (1 - glass[..., None]) + pic * glass[..., None]                        # the picture, through each screen

    alpha = mask(n, [(a, a, b, b)], corner * n) if inset or corner else np.ones((n, n))
    rgba = np.dstack([img, alpha * 255]).round().clip(0, 255).astype(np.uint8)
    return Image.fromarray(rgba, 'RGBA')


def save(img, path, size):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.resize((size, size), Image.LANCZOS).save(path)


app = tile(S, inset=0.098, corner=0.181).resize((1024, 1024), Image.LANCZOS)     # desktop: rounded tile with a margin
web = tile(S, inset=0.0, corner=0.0).resize((1024, 1024), Image.LANCZOS)          # web pages: full square, the system rounds it

icons = os.path.join(ROOT, 'desktop', 'src-tauri', 'icons')
save(app, os.path.join(icons, 'icon.png'), 1024)
save(app, os.path.join(icons, '32x32.png'), 32)
save(app, os.path.join(icons, '128x128.png'), 128)
save(app, os.path.join(icons, '128x128@2x.png'), 256)
app.save(os.path.join(icons, 'icon.ico'), sizes=[(s, s) for s in (16, 24, 32, 48, 64, 128, 256)])
app.save(os.path.join(icons, 'icon.icns'))
save(app, os.path.join(ROOT, 'docs', 'icon.png'), 256)
save(app, os.path.join(ROOT, 'desktop', 'ui', 'icon.png'), 256)
save(web.convert('RGB'), os.path.join(ROOT, 'public', 'icon-192.png'), 192)
save(web.convert('RGB'), os.path.join(ROOT, 'public', 'icon-512.png'), 512)
print('icons written')
