"""Синтетичні лінійні DNG для тестів: як у Samsung Expert RAW і Apple ProRAW.

IFD0 — 8-бітна мініатюра (NewSubfileType = 1) з DNGVersion, Make/Model, Orientation,
AsShotNeutral, EXIF і GPS; повнорозмірний кадр — у SubIFD (як ProRAW) або навпаки, кадр у IFD0
і мініатюра в SubIFD (main_in_ifd0, як Samsung Expert RAW): LinearRaw (34892), плитки чи
смуги, стиснення без стиснення / Deflate (з предиктором 2) / lossless JPEG / JPEG XL,
BlackLevel, WhiteLevel, DefaultCrop. Також DNG з мозаїкою Баєра (CFA), щоб перевіряти відмову.

Пишуть його scripts/check_parity.py, frontend/tests/fixtures/make_fixtures.py,
frontend/tests/e2e/make_photo.py і tests/test_dng.py.
"""

from __future__ import annotations

import struct
import zlib
from fractions import Fraction
from pathlib import Path

import numpy as np

BYTE, ASCII, SHORT, LONG, RATIONAL, UNDEFINED, SRATIONAL = 1, 2, 3, 4, 5, 7, 10
_FMT = {BYTE: "B", ASCII: "B", SHORT: "H", LONG: "I", RATIONAL: "I", UNDEFINED: "B", SRATIONAL: "i"}


def rational(v: float) -> list[int]:
    f = Fraction(v).limit_denominator(1_000_000)
    return [f.numerator, f.denominator]


class TiffWriter:
    """TIFF, складений вручну: дані й IFD у будь-якому порядку, IFD0 — останнім."""

    def __init__(self, big_endian: bool = False) -> None:
        self.e = ">" if big_endian else "<"
        self.buf = bytearray(b"MM\0\x2a" if big_endian else b"II\x2a\0") + b"\0\0\0\0"

    def blob(self, data: bytes) -> int:
        if len(self.buf) % 2:
            self.buf += b"\0"
        off = len(self.buf)
        self.buf += data
        return off

    def ifd(self, entries: dict[int, tuple[int, object]]) -> int:
        fields = []
        for tag in sorted(entries):
            typ, vals = entries[tag]
            if typ == ASCII:
                raw = str(vals).encode() + b"\0"
                count = len(raw)
            else:
                vals = list(vals)  # type: ignore[arg-type]
                raw = struct.pack(f"{self.e}{len(vals)}{_FMT[typ]}", *vals)
                count = len(vals) // 2 if typ in (RATIONAL, SRATIONAL) else len(vals)
            field = raw.ljust(4, b"\0") if len(raw) <= 4 else struct.pack(f"{self.e}I", self.blob(raw))
            fields.append(struct.pack(f"{self.e}HHI", tag, typ, count) + field)
        off = self.blob(struct.pack(f"{self.e}H", len(fields)) + b"".join(fields) + b"\0\0\0\0")
        return off

    def save(self, path: Path, ifd0: int) -> None:
        self.buf[4:8] = struct.pack(f"{self.e}I", ifd0)
        Path(path).write_bytes(bytes(self.buf))


def ljpeg_encode(a: np.ndarray, precision: int, predictor: int = 1, restart_rows: int = 0) -> bytes:
    """Lossless JPEG (SOF3) з кількома компонентами, як у ProRAW: a — H × W × C (uint16).

    Повільний, але простий: лише для маленьких тестових плиток. Таблиця Хаффмана — коди
    довжини 5 для категорій 0…16.
    """
    h, w, nc = a.shape
    a = a.astype(np.int64)
    out = bytearray(b"\xff\xd8")
    out += b"\xff\xc3" + struct.pack(">HBHHB", 8 + 3 * nc, precision, h, w, nc)
    for c in range(nc):
        out += bytes([c + 1, 0x11, 0])
    counts = [0] * 16
    counts[4] = 17
    out += b"\xff\xc4" + struct.pack(">H", 2 + 17 + 17) + bytes([0]) + bytes(counts) + bytes(range(17))
    if restart_rows:
        out += b"\xff\xdd" + struct.pack(">HH", 4, restart_rows * w)
    out += b"\xff\xda" + struct.pack(">HB", 6 + 2 * nc, nc)
    for c in range(nc):
        out += bytes([c + 1, 0x00])
    out += bytes([predictor, 0, 0])

    bits: list[str] = []
    data = bytearray()

    def flush(pad: bool) -> None:
        s = "".join(bits)
        if pad and len(s) % 8:
            s += "1" * (8 - len(s) % 8)
        n = len(s) // 8 * 8
        for i in range(0, n, 8):
            b = int(s[i:i + 8], 2)
            data.append(b)
            if b == 0xFF:
                data.append(0)
        bits[:] = [s[n:]]

    first = True
    for y in range(h):
        if restart_rows and y and y % restart_rows == 0:
            flush(True)
            data.extend(bytes([0xFF, 0xD0 + (y // restart_rows - 1) % 8]))
            first = True
        for x in range(w):
            for c in range(nc):
                if first:
                    pred = (1 << (precision - 1)) if x == 0 else a[y, x - 1, c]
                elif x == 0:
                    pred = a[y - 1, x, c]
                else:
                    ra, rb, rc = a[y, x - 1, c], a[y - 1, x, c], a[y - 1, x - 1, c]
                    pred = {1: ra, 2: rb, 3: rc, 4: ra + rb - rc, 5: ra + ((rb - rc) >> 1),
                            6: rb + ((ra - rc) >> 1), 7: (ra + rb) >> 1}[predictor]
                d = (int(a[y, x, c]) - int(pred)) & 0xFFFF
                if d >= 0x8000:
                    d -= 0x10000
                s = 16 if d == -0x8000 else abs(d).bit_length()
                bits.append(format(s, "05b"))
                if 0 < s < 16:
                    bits.append(format(d if d > 0 else d + (1 << s) - 1, f"0{s}b"))
            if len(bits) > 4096:
                flush(False)
        first = False
    flush(True)
    return bytes(out + data + b"\xff\xd9")


def _encode(tile: np.ndarray, compression: str, bits: int, e: str) -> tuple[int, bytes]:
    """Плитка H × W × C uint16 → (код стиснення TIFF, байти)."""
    if compression == "none":
        return 1, tile.astype(f"{e}u2").tobytes()
    if compression == "deflate":
        d = tile.astype(np.int64)
        d[:, 1:] = d[:, 1:] - d[:, :-1]  # горизонтальний предиктор 2 у межах рядка
        return 8, zlib.compress((d & 0xFFFF).astype(f"{e}u2").tobytes())
    if compression == "ljpeg":
        import imagecodecs
        # Одна компонента завширшки W·C — так кодують DNG, де ширина JPEG ≠ ширині плитки
        return 7, imagecodecs.ljpeg_encode(np.ascontiguousarray(tile.reshape(tile.shape[0], -1)), bitspersample=bits)
    if compression == "ljpeg3":
        return 7, ljpeg_encode(tile, bits, predictor=6)
    if compression in ("jxl", "jxl-lossy"):
        import imagecodecs
        arr = tile[:, :, 0] if tile.shape[2] == 1 else tile
        lossless = compression == "jxl"
        kw = dict(lossless=True) if lossless else dict(lossless=False, distance=0.5)
        return 52546, imagecodecs.jpegxl_encode(np.ascontiguousarray(arr), usecontainer=False, bitspersample=bits, **kw)
    raise ValueError(compression)


def exif_entries(w: TiffWriter, time_local: str | None, offset: str | None, gps: tuple[float, float, float] | None,
                 focal35: int | None, make: str) -> dict[int, tuple[int, object]]:
    """Make/Model і вказівники на EXIF та GPS для IFD0."""
    out: dict[int, tuple[int, object]] = {0x010F: (ASCII, make), 0x0110: (ASCII, "Parity DNG")}
    ex: dict[int, tuple[int, object]] = {0x829A: (RATIONAL, rational(10)), 0x8827: (SHORT, [1600])}
    if time_local:
        ex[0x9003] = (ASCII, time_local)
        if offset:
            ex[0x9011] = (ASCII, offset)
    if focal35:
        ex[0xA405] = (SHORT, [focal35])
    out[0x8769] = (LONG, [w.ifd(ex)])
    if gps:
        lat, lon, elev = gps

        def dms(v: float) -> list[int]:
            v = abs(v)
            d = int(v)
            m = int((v - d) * 60)
            s = (v - d - m / 60) * 3600
            return [d, 1, m, 1, round(s * 1000), 1000]

        g = {0: (BYTE, [2, 3, 0, 0]), 1: (ASCII, "N" if lat >= 0 else "S"), 2: (RATIONAL, dms(lat)),
             3: (ASCII, "E" if lon >= 0 else "W"), 4: (RATIONAL, dms(lon)), 5: (BYTE, [0]), 6: (RATIONAL, [round(elev), 1])}
        out[0x8825] = (LONG, [w.ifd(g)])
    return out


def write_linear_dng(path: Path, img: np.ndarray, *, bits: int = 16, compression: str = "jxl", tile: int | None = 256,
                     black: list[float] | None = None, white: float | None = None, neutral: list[float] | None = None,
                     crop: tuple[tuple[float, float], tuple[float, float]] | None = None, orientation: int = 1,
                     big_endian: bool = False, rational_levels: bool = False, exif: dict | None = None,
                     main_in_ifd0: bool = False, strip_rows: int = 16) -> None:
    """img — H × W × C (C = 1 чи 3) цілі відліки до 2^bits − 1. tile=None — смуги по strip_rows рядків
    (Samsung пише весь кадр однією смугою: strip_rows = висота)."""
    if img.ndim == 2:
        img = img[:, :, None]
    h, wd, c = img.shape
    w = TiffWriter(big_endian)
    e = w.e
    th = tw = tile
    if tile is None:
        tw, th = wd, min(strip_rows, h)
    offsets, counts = [], []
    comp = 1
    for y0 in range(0, h, th):
        for x0 in range(0, wd, tw):
            t = np.zeros((th, tw, c), np.uint16)
            part = img[y0:y0 + th, x0:x0 + tw]
            t[:part.shape[0], :part.shape[1]] = part
            if tile is None:
                t = t[:part.shape[0]]  # остання смуга — коротша
            comp, data = _encode(t, compression, bits, e)
            offsets.append(w.blob(data))
            counts.append(len(data))
            if tile is None:
                break
    # Без стиснення 12 біт у TIFF — це щільно упаковані відліки; ми пишемо їх у 16-бітних словах
    container = 16 if comp in (1, 8) else bits
    main: dict[int, tuple[int, object]] = {
        254: (LONG, [0]), 256: (LONG, [wd]), 257: (LONG, [h]), 258: (SHORT, [container] * c), 259: (SHORT, [comp]),
        262: (SHORT, [34892]), 277: (SHORT, [c]), 284: (SHORT, [1]),
    }
    if comp == 8:
        main[317] = (SHORT, [2])
    if tile is None:
        main.update({273: (LONG, offsets), 278: (LONG, [th]), 279: (LONG, counts)})
    else:
        main.update({322: (LONG, [tw]), 323: (LONG, [th]), 324: (LONG, offsets), 325: (LONG, counts)})
    if black is not None:
        main[50714] = (RATIONAL, [v for b in black for v in rational(b)]) if rational_levels else (SHORT, [round(b) for b in black])
    if white is not None:
        main[50717] = (LONG, [round(white)])
    if crop:
        (ox, oy), (sx, sy) = crop
        main[50719] = (RATIONAL, rational(ox) + rational(oy))
        main[50720] = (RATIONAL, rational(sx) + rational(sy))
    # Мініатюра 8-біт RGB (як у телефонах), без стиснення
    step = max(1, max(h, wd) // 64)
    thumb = (img[::step, ::step].astype(np.float64) / (2 ** bits - 1) * 255).clip(0, 255).astype(np.uint8)
    if thumb.shape[2] == 1:
        thumb = np.repeat(thumb, 3, axis=2)
    toff = w.blob(thumb.tobytes())
    small: dict[int, tuple[int, object]] = {
        254: (LONG, [1]), 256: (LONG, [thumb.shape[1]]), 257: (LONG, [thumb.shape[0]]), 258: (SHORT, [8, 8, 8]),
        259: (SHORT, [1]), 262: (SHORT, [2]), 273: (LONG, [toff]), 277: (SHORT, [3]),
        278: (LONG, [thumb.shape[0]]), 279: (LONG, [thumb.nbytes]),
    }
    # Samsung Expert RAW: кадр — сам IFD0, мініатюра — у SubIFD; ProRAW і Adobe — навпаки
    ifd0, child = (main, small) if main_in_ifd0 else (small, main)
    ifd0 = dict(ifd0)
    ifd0.update({274: (SHORT, [orientation]), 330: (LONG, [w.ifd(child)]), 50706: (BYTE, [1, 7, 0, 0]),
                 50707: (BYTE, [1, 4, 0, 0]), 50708: (ASCII, "SkyLabel Parity DNG")})
    if neutral:
        ifd0[50728] = (RATIONAL, [v for n in neutral for v in rational(n)])
    ifd0.update(exif_entries(w, make="TestCam", **(exif or {"time_local": None, "offset": None, "gps": None, "focal35": None})))
    w.save(path, w.ifd(ifd0))


def write_cfa_dng(path: Path, w_px: int = 64, h_px: int = 48) -> None:
    """DNG з мозаїкою Баєра (як у Google Pixel): браузерна версія його не читає."""
    w = TiffWriter()
    raw = (np.arange(w_px * h_px) % 1024).astype("<u2").reshape(h_px, w_px)
    off = w.blob(raw.tobytes())
    sub = w.ifd({254: (LONG, [0]), 256: (LONG, [w_px]), 257: (LONG, [h_px]), 258: (SHORT, [16]), 259: (SHORT, [1]),
                 262: (SHORT, [32803]), 273: (LONG, [off]), 277: (SHORT, [1]), 278: (LONG, [h_px]),
                 279: (LONG, [raw.nbytes]), 33421: (SHORT, [2, 2]), 33422: (BYTE, [0, 1, 1, 2])})
    toff = w.blob(bytes(8 * 6 * 3))
    w.save(path, w.ifd({254: (LONG, [1]), 256: (LONG, [8]), 257: (LONG, [6]), 258: (SHORT, [8, 8, 8]), 259: (SHORT, [1]),
                        262: (SHORT, [2]), 273: (LONG, [toff]), 277: (SHORT, [3]), 278: (LONG, [6]), 279: (LONG, [144]),
                        330: (LONG, [sub]), 50706: (BYTE, [1, 4, 0, 0]), 0x010F: (ASCII, "TestCam")}))
