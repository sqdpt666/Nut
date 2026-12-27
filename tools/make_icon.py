"""Generate Keynest app icon from the same simple lock language as the UI."""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "icons"
OUT.mkdir(exist_ok=True)
SIZE = 1024
im = Image.new("RGBA", (SIZE, SIZE))
d = ImageDraw.Draw(im)
d.rounded_rectangle((46, 46, 978, 978), radius=242, fill="#173C3C")
d.rounded_rectangle((72, 72, 952, 952), radius=220, fill="#206E61", outline="#45988A", width=8)
d.ellipse((598, -200, 1320, 512), fill="#26796B")
d.ellipse((676, -144, 1200, 372), fill="#206E61")
# Keyhole lock with a smooth arched shackle.
lock = Image.new("RGBA", (SIZE, SIZE))
b = ImageDraw.Draw(lock)
b.rounded_rectangle((515, 448, 775, 765), radius=48, fill="#1B4C42")
b.ellipse((482, 395, 808, 721), fill="#F8F4E3")
b.rounded_rectangle((500, 556, 790, 764), radius=34, fill="#F8F4E3")
d = ImageDraw.Draw(im)
d.arc((324, 216, 700, 642), 180, 360, fill="#F8F4E3", width=82)
d.line((365, 417, 365, 521), fill="#F8F4E3", width=82)
d.line((659, 417, 659, 521), fill="#F8F4E3", width=82)
d.rounded_rectangle((500, 552, 790, 764), radius=34, fill="#F8F4E3")
d.ellipse((610, 596, 680, 666), fill="#226759")
d.rounded_rectangle((630, 635, 660, 706), radius=14, fill="#226759")
# Bright corner accent.
d.rounded_rectangle((178, 176, 231, 361), radius=26, fill="#9AD2BB")
d.rounded_rectangle((142, 212, 267, 265), radius=26, fill="#9AD2BB")
im.resize((512, 512), Image.Resampling.LANCZOS).save(OUT / "128x128@2x.png")
im.resize((256, 256), Image.Resampling.LANCZOS).save(OUT / "icon.png")
im.resize((128, 128), Image.Resampling.LANCZOS).save(OUT / "128x128.png")
im.resize((32, 32), Image.Resampling.LANCZOS).save(OUT / "32x32.png")
im.save(OUT / "icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
