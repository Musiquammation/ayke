"""
Builds the extra animation rows of the Rally player sprite sheet.

    python3 scripts/rallyPlayerSprites.py

The first 8 rows of client/public/assets/games/rally/player.png are the
hand-drawn base animations (idle, walk, run, jump, fall, wall slide, wall jump,
wall hang). This script keeps them untouched and (re)generates the rows below
them by recombining their pixels: the upper body of one pose on the legs of
another, retouched faces and muddy boots. Running it again gives the same file.

Generated rows (32x48 frames, same palette, so the enemy recolor still works):
    8  THROW  wind-up, release, follow-through, recover
    9  HURT   knocked back, arms flailing, eyes squeezed shut
    10 MUD    trudging walk, boots and shins covered in mud
    11 CHEER  fist pump after hitting someone, happy eyes
    12 CHEER_RUN  the cheer upper body on the 8 running legs
    13 THROW_RUN  the throw upper body on running legs
"""
from pathlib import Path
from PIL import Image

FW, FH = 32, 48
BASE_ROWS = 8
COLS = 10
PATH = Path(__file__).resolve().parent.parent / "client/public/assets/games/rally/player.png"

OUTLINE = (0, 0, 0, 255)
SKIN = (236, 142, 95, 255)
SKIN_SHADE = (202, 100, 59, 255)
BELT = (174, 116, 6, 255)
EYE_WHITE = (223, 223, 223, 255)
MUD_DARK = (66, 40, 20, 255)
MUD = (101, 64, 33, 255)
MUD_LIGHT = (138, 94, 54, 255)
EMPTY = (0, 0, 0, 0)


def frame(sheet, row, col):
    return sheet.crop((col * FW, row * FH, col * FW + FW, row * FH + FH)).copy()


def opaque(px):
    return px[3] > 0


def belt_line(img):
    """First row holding belt pixels and the horizontal span of the hips on it."""
    for y in range(FH):
        xs = [x for x in range(FW) if img.getpixel((x, y)) == BELT]
        if xs:
            # The hips: the opaque run around the belt buckle on that row.
            left, right = min(xs), max(xs)
            while left > 0 and opaque(img.getpixel((left - 1, y))) and img.getpixel((left - 1, y)) != OUTLINE:
                left -= 1
            while right < FW - 1 and opaque(img.getpixel((right + 1, y))) and img.getpixel((right + 1, y)) != OUTLINE:
                right += 1
            return y, left - 1, right + 1
    raise ValueError("no belt in frame")


def arm_pixel(img, x, y):
    """Skin, or the outline right next to skin: hands and forearms, never legs or dust."""
    px = img.getpixel((x, y))
    if px in (SKIN, SKIN_SHADE):
        return True
    if px != OUTLINE:
        return False
    for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
        if 0 <= nx < FW and 0 <= ny < FH and img.getpixel((nx, ny)) in (SKIN, SKIN_SHADE):
            return True
    return False


def combine(upper_src, legs_src, dx=0, dy=0):
    """Upper body of `upper_src` (above its belt) on the legs of `legs_src`."""
    ub, ul, ur = belt_line(upper_src)
    lb, ll, lr = belt_line(legs_src)
    out = Image.new("RGBA", (FW, FH), EMPTY)
    # Legs: below the belt; on the two belt rows only the hips (no hanging hands).
    for y in range(lb, FH):
        for x in range(FW):
            if y < lb + 2 and not (ll <= x <= lr):
                continue
            px = legs_src.getpixel((x, y))
            if opaque(px):
                out.putpixel((x, y), px)
    # Upper body, aligned on the belt: everything above it, plus whatever
    # hangs next to the hips (hands, sleeves) on the next rows.
    ox = (ll + lr) // 2 - (ul + ur) // 2 + dx
    oy = lb - ub + dy
    for y in range(FH):
        for x in range(FW):
            px = upper_src.getpixel((x, y))
            if not opaque(px):
                continue
            if y >= ub and (ul <= x <= ur or not arm_pixel(upper_src, x, y)):
                continue
            tx, ty = x + ox, y + oy
            if 0 <= tx < FW and 0 <= ty < FH:
                out.putpixel((tx, ty), px)
    return out


def eyes(img):
    """Top-left corners of the 2x2 eye blocks (eye white at the bottom-left)."""
    found = []
    for y in range(1, 26):
        for x in range(FW):
            if img.getpixel((x, y)) == EYE_WHITE:
                found.append((x, y - 1))
    return found


def squeeze_eyes(img):
    """Eyes shut tight: a dark slit on the lower row."""
    for x, y in eyes(img):
        for i in range(2):
            img.putpixel((x + i, y), SKIN)
            img.putpixel((x + i, y + 1), OUTLINE)
    return img


def happy_eyes(img):
    """Smiling eyes: a dark arc on the upper row."""
    for x, y in eyes(img):
        for i in range(2):
            img.putpixel((x + i, y), OUTLINE)
            img.putpixel((x + i, y + 1), SKIN)
    return img


def muddy(img, phase):
    """Coats the boots and shins in mud, with a wobbly top edge."""
    bottom = max(y for y in range(FH) for x in range(FW) if opaque(img.getpixel((x, y))))
    for x in range(FW):
        level = bottom - 8 + ((x * 7 + phase * 3) % 5 == 0) - ((x * 5 + phase) % 7 == 0)
        for y in range(level, FH):
            px = img.getpixel((x, y))
            if not opaque(px):
                continue
            if px == OUTLINE:
                img.putpixel((x, y), MUD_DARK)
            elif y == level:
                img.putpixel((x, y), MUD_LIGHT)
            else:
                img.putpixel((x, y), MUD if (x + y + phase) % 4 else MUD_DARK)
    # A few splashes on the pants.
    for sx, sy in ((3, 9), (5, 13), (2, 11)):
        x = (sx * (phase + 3) + 9) % 14 + 9
        y = bottom - sy + phase % 2
        if opaque(img.getpixel((x, y))) and img.getpixel((x, y)) != OUTLINE:
            img.putpixel((x, y), MUD)
    return img


def build():
    sheet = Image.open(PATH).convert("RGBA")
    base = sheet.crop((0, 0, COLS * FW, BASE_ROWS * FH))
    f = lambda row, col: frame(base, row, col)
    idle, run, fall = f(0, 0), f(2, 0), f(4, 0)

    rows = []
    # THROW: both arms overhead, arm whipped forward on a lunge, follow-through, back.
    rows.append([
        combine(f(4, 1), idle, dy=1),
        combine(f(7, 1), f(2, 1)),
        combine(f(7, 1), idle),
        combine(f(3, 2), idle),
    ])
    # HURT: flailing arms on dangling legs, eyes squeezed shut.
    rows.append([squeeze_eyes(combine(f(3, c), f(4, l))) for c, l in ((4, 0), (5, 1), (3, 2), (5, 3))])
    # MUD: the walk cycle, sunk in mud up to the shins.
    rows.append([muddy(f(1, c), c) for c in range(COLS)])
    # CHEER: fist pumps and raised arms, smiling.
    rows.append([
        happy_eyes(combine(f(5, 1), idle)),
        happy_eyes(combine(f(4, 2), idle)),
        happy_eyes(combine(f(5, 1), idle)),
        happy_eyes(idle.copy()),
    ])
    # Players never stop running: the same gestures on the run cycle.
    cheer_arms = [f(5, 1), f(4, 2), f(5, 1), f(4, 0)]
    rows.append([happy_eyes(combine(cheer_arms[c % 4], f(2, c))) for c in range(8)])
    throw_arms = [f(4, 1), f(7, 1), f(7, 1), f(3, 2)]
    rows.append([combine(throw_arms[c], f(2, c * 2 + 1)) for c in range(4)])

    out = Image.new("RGBA", (COLS * FW, (BASE_ROWS + len(rows)) * FH), EMPTY)
    out.paste(base, (0, 0))
    for r, frames in enumerate(rows):
        for c, img in enumerate(frames):
            out.paste(img, (c * FW, (BASE_ROWS + r) * FH))
    out.save(PATH)
    print(f"{PATH.name}: {out.width}x{out.height}, rows {BASE_ROWS}..{BASE_ROWS + len(rows) - 1} generated")


if __name__ == "__main__":
    build()
