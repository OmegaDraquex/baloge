#!/usr/bin/env python3
"""Generate crisp opaque iOS/iPadOS apple-touch-icon and PWA manifest icons from resources/icon.png."""
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "resources" / "icon.png"
PUBLIC = ROOT / "public"
ICONS_DIR = PUBLIC / "icons"
BG_COLOR = (24, 37, 60, 255)  # #18253C matching Android ic_launcher_background


def make_opaque_square(img: Image.Image, size: int, pad_ratio: float = 0.0) -> Image.Image:
    canvas = Image.new("RGBA", (size, size), BG_COLOR)
    inner = int(round(size * (1.0 - 2.0 * pad_ratio)))
    resized = img.resize((inner, inner), Image.Resampling.LANCZOS)
    offset = (size - inner) // 2
    canvas.alpha_composite(resized, (offset, offset))
    return canvas.convert("RGB")


def main() -> None:
    if not SRC.exists():
        raise FileNotFoundError(f"Source icon not found: {SRC}")
    ICONS_DIR.mkdir(parents=True, exist_ok=True)
    src = Image.open(SRC).convert("RGBA")

    # Opaque 180x180 for iPhone & iPad Home Screen (avoids black corners on iOS)
    make_opaque_square(src, 180, pad_ratio=0.0).save(PUBLIC / "apple-touch-icon.png", optimize=True)

    # Standard manifest icons (any)
    make_opaque_square(src, 192, pad_ratio=0.0).save(ICONS_DIR / "icon-192.png", optimize=True)
    make_opaque_square(src, 512, pad_ratio=0.0).save(ICONS_DIR / "icon-512.png", optimize=True)

    # Maskable icon with ~10% safe-zone inset for Android adaptive masks
    make_opaque_square(src, 512, pad_ratio=0.10).save(ICONS_DIR / "icon-512-maskable.png", optimize=True)

    print("[gen-pwa-icons] Generated apple-touch-icon.png (180x180) and public/icons/icon-{192,512,512-maskable}.png")


if __name__ == "__main__":
    main()
