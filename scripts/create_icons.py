"""Create the small raster icons required by iPad home-screen installation."""

from __future__ import annotations

import struct
import zlib
from pathlib import Path

OUTPUT = Path(__file__).resolve().parents[1] / "public/icons"
BACKGROUND = (255, 255, 255)
BLUE = (131, 203, 230)
PATHS = (
    ((104, 304), (256, 178), (408, 304)),
    ((104, 350), (256, 224), (408, 350)),
)
SEGMENTS = tuple(
    (start[0], start[1], end[0] - start[0], end[1] - start[1],
     (end[0] - start[0]) ** 2 + (end[1] - start[1]) ** 2)
    for path in PATHS for start, end in zip(path, path[1:])
)
STROKE_RADIUS_SQUARED = 10 ** 2


def chunk(kind: bytes, payload: bytes) -> bytes:
    return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", zlib.crc32(kind + payload) & 0xFFFFFFFF)


def blend(a: tuple[int, int, int], b: tuple[int, int, int], amount: float) -> tuple[int, int, int]:
    return tuple(round(a[i] * (1 - amount) + b[i] * amount) for i in range(3))


def on_stroke(x: float, y: float) -> bool:
    for start_x, start_y, dx, dy, length_squared in SEGMENTS:
        position = max(0.0, min(1.0, ((x - start_x) * dx + (y - start_y) * dy) / length_squared))
        distance_x = x - (start_x + position * dx)
        distance_y = y - (start_y + position * dy)
        if distance_x * distance_x + distance_y * distance_y <= STROKE_RADIUS_SQUARED:
            return True
    return False


def render(size: int) -> bytes:
    rows = bytearray()
    samples = (0.2, 0.5, 0.8)
    scale = 512 / size
    for y in range(size):
        rows.append(0)
        for x in range(size):
            if 90 <= x * scale <= 422 and 164 <= y * scale <= 364:
                coverage = sum(
                    on_stroke((x + ox) * scale, (y + oy) * scale)
                    for oy in samples for ox in samples
                ) / len(samples) ** 2
                color = blend(BACKGROUND, BLUE, coverage)
            else:
                color = BACKGROUND
            rows.extend(color)
    header = b"\x89PNG\r\n\x1a\n"
    image_header = struct.pack(">2I5B", size, size, 8, 2, 0, 0, 0)
    return header + chunk(b"IHDR", image_header) + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b"")


def main() -> None:
    OUTPUT.mkdir(parents=True, exist_ok=True)
    for filename, size in (("icon-192.png", 192), ("icon-512.png", 512), ("apple-touch-icon.png", 180)):
        (OUTPUT / filename).write_bytes(render(size))
        print(f"生成: {filename} ({size}×{size})")


if __name__ == "__main__":
    main()
