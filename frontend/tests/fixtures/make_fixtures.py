"""Еталони для тестів TS-рушія (frontend/tests), пораховані Python-кодом сервера.

Тести TS-рушія звіряють його з цими числами: так перевіряється не лише сам TS-код,
а й те, що він не розійшовся зі своїм Python-двійником.

- sky.json — sky.bodies (de421), sky.star_altaz і sky.horizontal для кількох моментів і місць;
- exif_*.jpg + exif.json — крихітні JPEG з різним EXIF і що з них читає ingest.read_meta.

Перегенерувати (потрібні залежності сервера, каталог не потрібен):
    python frontend/tests/fixtures/make_fixtures.py
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from astropy.wcs import WCS
from PIL import Image

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[2]))

from sky_label import ingest, sky  # noqa: E402

W, H = 4000, 3000
TIMES = ["2024-11-01T20:30:01+00:00", "2025-04-19T21:00:00+00:00", "2026-12-19T22:00:00+00:00",
         "2030-06-01T01:00:00+00:00"]
PLACES = {
    "lviv": (49.8397, 24.0297, 300.0),
    "cape_town": (-33.9249, 18.4241, 20.0),
}


def tan(crval, scale=0.01) -> WCS:
    w = WCS(naxis=2)
    w.wcs.crpix = [W / 2 + 1, H / 2 + 1]
    w.wcs.crval = list(crval)
    w.wcs.cd = [[-scale, 0], [0, scale]]
    w.wcs.ctype = ["RA---TAN", "DEC--TAN"]
    w.wcs.set()
    return w


def when(s: str) -> datetime:
    return datetime.fromisoformat(s)


def sky_reference() -> dict:
    ts, eph = sky.ephemeris()
    out = {"W": W, "H": H, "bodies": [], "stars": [], "horizontal": []}
    # Тіла: кадр 40°×30° з центром на кожному тілі, тож усі дев'ять потрапляють у свій кадр
    for t in TIMES:
        for place, (lat, lon, elev) in PLACES.items():
            obs = sky._observer(lat, lon, elev).at(ts.from_datetime(when(t)))
            for name, key in sky.BODIES:
                ra, dec, _ = obs.observe(eph[key]).radec()
                crval = [float(ra._degrees), float(dec.degrees)]
                got = [b for b in sky.bodies(tan(crval), W, H, when(t), lat, lon, elev, np.empty((0, 4)))
                       if b["name"] == name]
                out["bodies"].append({"time": t, "place": [lat, lon, elev], "crval": crval, "scale": 0.01,
                                      "body": got[0]})
    # Зорі: випадкові напрямки по всьому небу
    rng = np.random.default_rng(1)
    ra = rng.uniform(0, 360, 40)
    dec = np.degrees(np.arcsin(rng.uniform(-1, 1, 40)))
    for t in TIMES[:2]:
        for place, (lat, lon, elev) in PLACES.items():
            alt, alt_r, az = sky.star_altaz(ra, dec, when(t), lat, lon, elev)
            out["stars"].append({"time": t, "place": [lat, lon, elev], "ra": ra.tolist(), "dec": dec.tolist(),
                                 "alt": alt.tolist(), "alt_refracted": alt_r.tolist(), "az": az.tolist()})
    # Сітка горизонту: кадр над горизонтом, кадр із зенітом, кадр через горизонт
    lat, lon, elev = PLACES["lviv"]
    t = TIMES[1]
    obs = sky._observer(lat, lon, elev).at(ts.from_datetime(when(t)))
    for alt, az in [(40, 120), (85, 200), (3, 300)]:
        ra, dec, _ = obs.from_altaz(alt_degrees=alt, az_degrees=az).radec()
        crval = [float(ra._degrees), float(dec.degrees)]
        out["horizontal"].append({"time": t, "place": [lat, lon, elev], "crval": crval, "scale": 0.02,
                                  "result": sky.horizontal(tan(crval, 0.02), W, H, when(t), lat, lon, elev)})
    return out


def exif_fixtures() -> dict:
    """JPEG 8×8 з різним EXIF; очікуване — те, що з них читає сервер."""
    from PIL.ExifTags import IFD
    from PIL.TiffImagePlugin import IFDRational as R

    cases = {
        # Повний набір: час із поясом і частками секунди, GPS на південь і захід, висота нижче моря
        "exif_full.jpg": {
            "exif": {0x010F: "TestCam", 0x0110: "Synthetic S24"},
            "ifd": {0x9003: "2024:11:01 22:30:01", 0x9011: "+02:00", 0x9291: "250",
                    0x829A: R(1, 250), 0x920A: R(24, 10), 0xA405: 23, 0x8827: 800},
            "gps": {1: "S", 2: (R(33), R(55), R(2964, 100)), 3: "W", 4: (R(18), R(25), R(2676, 100)),
                    5: b"\x01", 6: R(31, 1)},
        },
        # Місцевий час без поясу: планети не рахуються, а час видно в попередженні
        "exif_local.jpg": {"exif": {}, "ifd": {0x9003: "2025:04:19 23:54:31", 0x829A: R(8, 1)}, "gps": {}},
        # GPS 0, 0 — заглушка частини телефонів: має ігноруватися
        "exif_gps_zero.jpg": {"exif": {}, "ifd": {0x9003: "2025:04:19 21:54:31", 0x9011: "+03:00"},
                              "gps": {1: "N", 2: (R(0), R(0), R(0)), 3: "E", 4: (R(0), R(0), R(0))}},
        # Лише DateTime (час останньої зміни файлу, його ставить редактор): це не час зйомки
        "exif_edited.jpg": {"exif": {0x0132: "2025:06:01 12:00:00"}, "ifd": {0x9010: "+03:00"}, "gps": {}},
        # Без DateTimeOriginal: береться DateTimeDigitized зі своїм поясом, а не новіший DateTime
        "exif_digitized.jpg": {"exif": {0x0132: "2025:06:01 12:00:00"},
                               "ifd": {0x9004: "2025:04:19 21:54:31", 0x9012: "+03:00", 0x9292: "5"}, "gps": {}},
        # Без EXIF узагалі
        "exif_none.jpg": None,
    }
    expected = {}
    for name, spec in cases.items():
        im = Image.new("RGB", (8, 8), (10, 10, 20))
        path = HERE / name
        if spec is None:
            im.save(path, quality=90)
        else:
            ex = Image.Exif()
            for k, v in spec["exif"].items():
                ex[k] = v
            for k, v in spec["ifd"].items():
                ex.get_ifd(IFD.Exif)[k] = v
            for k, v in spec["gps"].items():
                ex.get_ifd(IFD.GPSInfo)[k] = v
            im.save(path, quality=90, exif=ex)
        expected[name] = ingest.read_meta(path).to_dict()
    return expected


def size_fixtures() -> None:
    """Невеликі файли інших форматів для limits.imageSize: розмір має читатися із заголовка."""
    import pillow_heif

    im = Image.new("RGB", (64, 48), (10, 10, 20))
    im.save(HERE / "size_64x48.gif")
    im.save(HERE / "size_64x48.bmp")
    im.save(HERE / "size_64x48.avif", quality=30)
    pillow_heif.from_pillow(im).save(HERE / "size_64x48.heic", quality=30)


def main() -> None:
    (HERE / "sky.json").write_text(json.dumps(sky_reference(), separators=(",", ":")), encoding="utf-8")
    (HERE / "exif.json").write_text(json.dumps(exif_fixtures(), indent=1, ensure_ascii=False), encoding="utf-8")
    size_fixtures()
    for p in sorted(HERE.iterdir()):
        if p.suffix in (".json", ".jpg"):
            print(f"{p.name}: {p.stat().st_size} Б")


if __name__ == "__main__":
    main()
