"""Generate the app's own green checklist logo (PNG + ICO + ICNS)."""
from pathlib import Path
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent
S = 1024


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def make_logo():
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # Green rounded tile with subtle vertical gradient
    tile = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    td = ImageDraw.Draw(tile)
    top, bottom = (49, 199, 99), (22, 145, 68)
    for y in range(S):
        td.line([(0, y), (S, y)], fill=lerp(top, bottom, y / S) + (255,))
    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle((36, 36, S - 36, S - 36), radius=210, fill=255)
    img.paste(tile, (0, 0), mask)

    # Soft inner highlight border
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((44, 44, S - 44, S - 44), radius=202,
                        outline=(255, 255, 255, 58), width=10)

    # Three checklist rows: bold white check + white bar
    rows = [290, 512, 734]
    for cy in rows:
        # checkmark
        d.line([(205, cy + 8), (255, cy + 58), (348, cy - 48)],
               fill=(255, 255, 255, 255), width=46, joint="curve")
        # rounded text bar
        d.rounded_rectangle((420, cy - 26, 810, cy + 26), radius=26,
                            fill=(255, 255, 255, 245))

    # Small gold accent dot at top-right (distinct from the reference store icon)
    d.ellipse((772, 150, 872, 250), fill=(255, 212, 92, 255))

    return img


def main():
    logo = make_logo()
    for size, name in [(256, "icon.png"), (64, "icon_64.png"), (32, "tray.png")]:
        logo.resize((size, size), Image.Resampling.LANCZOS).save(OUT / name)
    ico_sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
    logo.resize((256, 256), Image.Resampling.LANCZOS).save(
        OUT / "icon.ico", sizes=ico_sizes
    )
    logo.save(OUT / "icon.icns", format="ICNS")
    print("generated:", ", ".join(p.name for p in sorted(OUT.glob("icon*")) + sorted(OUT.glob("tray*"))))


if __name__ == "__main__":
    main()
