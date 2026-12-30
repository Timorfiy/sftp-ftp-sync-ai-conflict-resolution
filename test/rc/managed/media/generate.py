"""Create and verify two original byte-transfer fixture sets in a NEW directory."""

import argparse
import hashlib
import importlib.metadata
import json
from pathlib import Path
import subprocess
import sys
import zipfile

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont
import imageio_ffmpeg
from PIL import Image
from pypdf import PdfReader


def check(condition, message):
    if not condition:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def pdf(path, version):
    # A vector-only single page, with no imported fonts or image streams.
    stream = (
        "0.91 0.94 0.98 rg 0 0 200 140 re f\n"
        "0.19 0.3 0.68 rg 25 28 150 84 re f\n"
        f"0.83 0.43 0.15 rg {24 + 19 * version} 40 56 60 re f\n"
        "0.99 0.97 0.9 rg 116 40 m 155 82 l 155 40 l h f\n"
    ).encode("ascii")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 140] /Resources << >> /Contents 4 0 R >>",
        b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"endstream",
    ]
    content = bytearray(b"%PDF-1.4\n%\xe3\xe4\xcf\xd3\n")
    entries = [b"0000000000 65535 f \n"]
    for index, obj in enumerate(objects, 1):
        entries.append(b"%010d 00000 n \n" % len(content))
        content.extend(b"%d 0 obj\n" % index + obj + b"\nendobj\n")
    offset = len(content)
    content.extend(b"xref\n0 5\n" + b"".join(entries))
    content.extend(b"trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % offset)
    path.write_bytes(content)
    doc = PdfReader(path, strict=True)
    check(len(doc.pages) == 1 and doc.pages[0].get_contents().get_data() == stream, "Bad PDF")


def glyph(contours):
    pen = TTGlyphPen(None)
    for outline in contours:
        pen.moveTo(outline[0])
        for point in outline[1:]:
            pen.lineTo(point)
        pen.closePath()
    return pen.glyph()


def woff2(path, version):
    # All contours in the fixture, including .notdef, are drawn here.
    outer = [(60, 0), (60, 700), (540, 700), (540, 0)]
    inner = [(155, 110), (445, 110), (445, 590), (155, 590)]
    apex = 240 + 35 * version
    outlines = {
        ".notdef": [outer, inner],
        "space": [],
        "peak": [[(40, 0), (apex, 730), (560, 0), (440, 0),
                  (apex, 420), (160, 0)]],
        "kite": [[(40, 350), (300, 720), (560, 350), (300, -20)],
                 [(175, 350), (300, 145), (425, 350), (300, 555)]],
        "steps": [[(40, 0), (40, 200), (185, 200), (185, 420), (340, 420),
                   (340, 650), (550, 650), (550, 0)]],
    }
    names = {32: "space", 65: "peak", 79: "kite", 83: "steps"}
    builder = FontBuilder(1000, isTTF=True)
    builder.setupGlyphOrder(list(outlines))
    builder.setupCharacterMap(names)
    builder.setupGlyf({name: glyph(lines) for name, lines in outlines.items()})
    builder.setupHorizontalMetrics({name: (600, 60 if name == ".notdef" else 0 if name == "space" else 40)
                                    for name in outlines})
    builder.setupHorizontalHeader(ascent=800, descent=-200)
    builder.setupNameTable({"familyName": "Transfer Shapes", "styleName": "Regular",
                            "fullName": "Transfer Shapes Regular", "psName": "TransferShapes-Regular",
                            "version": f"Version 1.00{version}"})
    builder.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200)
    builder.setupPost()
    builder.setupMaxp()
    builder.font["head"].created = builder.font["head"].modified = 3800000000
    builder.font.recalcTimestamp = False
    builder.font.flavor = "woff2"
    builder.save(path)
    with TTFont(path, checkChecksums=2) as font:
        check(font.flavor == "woff2" and font.getBestCmap() == names, "Bad WOFF2 character map")
        check(font["maxp"].numGlyphs == 5 and font["glyf"]["kite"].numberOfContours == 2, "Bad WOFF2 contours")


def pixels(version, frame=0):
    width, height = 96, 64
    image = Image.new("RGB", (width, height))
    data = image.load()
    for x in range(width):
        for y in range(height):
            dx = x - (10 + 6 * frame)
            dy = y - (33 + 5 * version)
            data[x, y] = (230, 160, 50) if dx * dx + dy * dy < 72 else (
                (2 * x + 23 * version) % 256, (3 * y + x + frame) % 256, 200 - y)
    return image


def movie(path, version, ffmpeg):
    frames = b"".join(pixels(version, frame).tobytes() for frame in range(12))
    options = dict(stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30, check=True,
                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    subprocess.run([ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-f", "rawvideo",
                    "-pix_fmt", "rgb24", "-s", "96x64", "-r", "12", "-i", "pipe:0",
                    "-map", "0:v:0", "-an", "-map_metadata", "-1", "-threads", "1",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "medium",
                    "-fflags", "+bitexact", "-flags:v", "+bitexact", "-movflags", "+faststart",
                    "-n", str(path)], input=frames, **options)
    decoded = subprocess.run([ffmpeg, "-nostdin", "-hide_banner", "-v", "info", "-i", str(path),
                              "-map", "0:v:0", "-threads", "1", "-pix_fmt", "rgb24",
                              "-f", "rawvideo", "pipe:1"], **options)
    check(len(decoded.stdout) == len(frames) and b"Audio:" not in decoded.stderr and
          b"Video: h264" in decoded.stderr, "Bad MP4 video stream")
    check(decoded.stdout[:96 * 64 * 3] != decoded.stdout[-96 * 64 * 3:], "MP4 has no motion")


def make(folder, version, ffmpeg):
    folder.mkdir()
    (folder / "page.php").write_bytes(f"<?php\r\necho 'Макет {version}';\n".encode())
    (folder / "style.css").write_bytes(f"\ufeff.sample {{ margin: {version}px; }}\r\n".encode())
    text = f"\ufeffКонтроль {version}\r\nline\nend"
    (folder / "utf16.txt").write_bytes(text.encode("utf-16-le"))
    check((folder / "utf16.txt").read_bytes().decode("utf-16-le") == text, "Bad UTF-16LE")
    (folder / "empty.txt").write_bytes(b"before" if version == 1 else b"")
    image = pixels(version)
    for name, kind in [("photo.jpg", "JPEG"), ("image.png", "PNG")]:
        image.save(folder / name, format=kind)
        with Image.open(folder / name) as verified:
            verified.load()
            check(verified.size == image.size and verified.format == kind, "Bad " + kind)
    pdf(folder / "doc.pdf", version)
    woff2(folder / "font.woff2", version)
    movie(folder / "clip.mp4", version, ffmpeg)
    names = ("page.php", "style.css", "image.png")
    with zipfile.ZipFile(folder / "archive.zip", "x") as archive:
        for name in names:
            meta = zipfile.ZipInfo(name, (2025, 1, 1, 0, 0, 0))
            archive.writestr(meta, (folder / name).read_bytes(), compress_type=zipfile.ZIP_DEFLATED)
    with zipfile.ZipFile(folder / "archive.zip") as archive:
        check(archive.testzip() is None and all(archive.read(name) == (folder / name).read_bytes()
                                              for name in names), "Bad ZIP")
    # Block boundaries, a partial tail and reproducible high entropy.
    with (folder / "big.bin").open("xb") as target:
        for block in range(33):
            target.write(hashlib.shake_256(f"media-{version}-{block}".encode()).digest(1 << 20))
        target.write(bytes((0, 255, 13, 10, version)))
    return {p.name: {"bytes": p.stat().st_size, "sha256": digest(p)}
            for p in sorted(folder.iterdir())}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    folder = parser.parse_args().destination.resolve()
    folder.mkdir(parents=True, exist_ok=False)
    ffmpeg = Path(imageio_ffmpeg.get_ffmpeg_exe()).resolve(strict=True)
    check(ffmpeg.is_relative_to(Path(sys.prefix).resolve()), "Use the isolated FFmpeg wheel")
    output = {"python": sys.version.split()[0], "ffmpeg": imageio_ffmpeg.get_ffmpeg_version(),
              "packages": {name: importlib.metadata.version(name) for name in
                           ("fonttools", "brotli", "imageio-ffmpeg", "pillow", "pypdf")},
              "validation": {"fontGlyphs": 5, "decodedFrames": 12, "video": "H.264",
                             "audioStreams": 0, "resolution": [96, 64], "zipEntries": 3,
                             "pdfPages": 1, "unsupportedText": "UTF-16LE BOM"}}
    output["original"] = make(folder / "original", 1, ffmpeg)
    output["revision"] = make(folder / "revision", 2, ffmpeg)
    check(len(output["original"]) == 11 and all(item["sha256"] != output["revision"][name]["sha256"]
                                               for name, item in output["original"].items()), "Missing revision")
    (folder / "manifest.json").write_text(json.dumps(output, indent=2) + "\n", encoding="utf-8")
    print("Validated both sets of 11 original fixtures, including silent MP4 and WOFF2.")


if __name__ == "__main__":
    main()
