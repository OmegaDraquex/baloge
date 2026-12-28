import os
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "resources" / "icon.png"
RES = ROOT / "android" / "app" / "src" / "main" / "res"

raw = Image.open(SRC).convert("RGBA")
w, h = raw.size
# Sample background color near top-center (inside the rounded corners)
bg_r, bg_g, bg_b, _ = raw.getpixel((w // 2, max(8, h // 40)))
bg_hex = f"#{bg_r:02x}{bg_g:02x}{bg_b:02x}".upper()
print(f"Source: {w}x{h}, sampled adaptive background: {bg_hex}")

# Composite onto solid matching background square to avoid transparent rounded-corner seams
base = Image.new("RGBA", (w, h), (bg_r, bg_g, bg_b, 255))
base.alpha_composite(raw)
base_rgb = base.convert("RGB")

# Save repo & web 512x512 icons
(ROOT / "resources").mkdir(parents=True, exist_ok=True)
icon_512 = base_rgb.resize((512, 512), Image.Resampling.LANCZOS)
icon_512.save(ROOT / "resources" / "icon.png")
icon_512.save(ROOT / "public" / "icon.png")
print("Wrote resources/icon.png and public/icon.png (512x512)")

# Write adaptive icon background color
bg_xml = RES / "values" / "ic_launcher_background.xml"
bg_xml.write_text(
    f'<?xml version="1.0" encoding="utf-8"?>\n'
    f'<resources>\n'
    f'    <color name="ic_launcher_background">{bg_hex}</color>\n'
    f'</resources>\n',
    encoding="utf-8",
)
print(f"Updated {bg_xml} -> {bg_hex}")

# Mipmap densities
densities = {
    "mdpi": (48, 108),
    "hdpi": (72, 162),
    "xhdpi": (96, 216),
    "xxhdpi": (144, 324),
    "xxxhdpi": (192, 432),
}

for density, (icon_px, fg_px) in densities.items():
    out_dir = RES / f"mipmap-{density}"
    out_dir.mkdir(parents=True, exist_ok=True)

    # Square legacy icon
    sq = base.resize((icon_px, icon_px), Image.Resampling.LANCZOS)
    sq.convert("RGB").save(out_dir / "ic_launcher.png")

    # Round legacy icon (clean antialiased circle mask via 4x supersampling)
    mask_big = Image.new("L", (icon_px * 4, icon_px * 4), 0)
    draw = ImageDraw.Draw(mask_big)
    draw.ellipse((0, 0, icon_px * 4 - 1, icon_px * 4 - 1), fill=255)
    mask = mask_big.resize((icon_px, icon_px), Image.Resampling.LANCZOS)
    rnd = Image.new("RGBA", (icon_px, icon_px), (0, 0, 0, 0))
    rnd.paste(sq, (0, 0), mask)
    rnd.save(out_dir / "ic_launcher_round.png")

    # Adaptive foreground: keep artwork centered at 74% inside safe zone
    fg_canvas = Image.new("RGBA", (fg_px, fg_px), (0, 0, 0, 0))
    art_px = round(fg_px * 0.74)
    art = raw.resize((art_px, art_px), Image.Resampling.LANCZOS)
    offset = (fg_px - art_px) // 2
    fg_canvas.alpha_composite(art, (offset, offset))
    fg_canvas.save(out_dir / "ic_launcher_foreground.png")

    print(f"Generated mipmap-{density}: icon={icon_px}, round={icon_px}, fg={fg_px}")

# Dark splash screens (#0e1014) matching exact existing dimensions
splash_bg = (0x0E, 0x10, 0x14)
splash_files = list(RES.glob("drawable*/splash.png"))
for sp in splash_files:
    with Image.open(sp) as old:
        sw, sh = old.size
    canvas = Image.new("RGB", (sw, sh), splash_bg)
    art_size = max(64, round(min(sw, sh) * 0.28))
    art = raw.resize((art_size, art_size), Image.Resampling.LANCZOS)
    ox = (sw - art_size) // 2
    oy = (sh - art_size) // 2
    canvas.paste(art, (ox, oy), art)
    canvas.save(sp)
    print(f"Generated splash: {sp.relative_to(RES)} ({sw}x{sh})")
