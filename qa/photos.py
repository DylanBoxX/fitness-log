"""Generate only synthetic image fixtures for an isolated Android test device."""
from pathlib import Path
import sys
from PIL import Image, ImageDraw

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
for index, name in enumerate(("baseline", "refresh", "manual-one", "manual-two", "supplement")):
    image = Image.new("RGB", (360, 220), (23 + index * 28, 74, 96))
    draw = ImageDraw.Draw(image)
    draw.rectangle((24, 24, 336, 196), outline="white", width=3)
    draw.text((48, 92), "TRAINING QA  /  " + name, fill="white")
    exif = Image.Exif()
    if index != 1:
        exif[0x8769] = {0x9003: "2026:11:%02d 12:34:56" % (index + 1)}
    image.save(out / (name + ".jpg"), exif=exif)
