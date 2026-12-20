"""Еталони для тестів TS-рушія (frontend/tests), пораховані Python-кодом сервера.

Тести TS-рушія звіряють його з цими числами: так перевіряється не лише сам TS-код,
а й те, що він не розійшовся зі своїм Python-двійником.

- sky.json — sky.bodies (de421), sky.star_altaz і sky.horizontal для кількох моментів і місць;
- exif_*.jpg + exif.json — крихітні JPEG з різним EXIF і що з них читає ingest.read_meta;
- dng/*.dng + dng.json — крихітні лінійні DNG (усі підтримані стиснення, повороти, обрізання)
  і що з них роблять ingest.load_image (gray, прев'ю) та read_meta; dng/cfa.dng — мозаїка Баєра;
  dng/restart.ljp — lossless JPEG з інтервалами перезапуску (liblj92 їх не читає, еталон — самі відліки).

Перегенерувати (потрібні залежності сервера, каталог не потрібен):
    python frontend/tests/fixtures/make_fixtures.py
"""

from __future__ import annotations

import base64
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from astropy.wcs import WCS
from PIL import Image

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[2]))
sys.path.insert(0, str(HERE.parents[2] / "scripts"))

import make_dng  # noqa: E402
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
        # Частки секунди з провідним нулем (Samsung: «0377» = 0,0377 с — точніше за мілісекунду)
        "exif_subsec.jpg": {"exif": {}, "ifd": {0x9003: "2024:11:01 22:26:27", 0x9011: "+02:00", 0x9291: "0377"}, "gps": {}},
        # Без поясу: нульова частка не дописується, а 7 цифр округлюються до мікросекунд з переносом у секунди
        "exif_subsec_local.jpg": {"exif": {}, "ifd": {0x9003: "2025:04:19 23:59:59", 0x9291: "9999996"}, "gps": {}},
        "exif_subsec_zero.jpg": {"exif": {}, "ifd": {0x9003: "2025:04:19 23:54:31", 0x9291: "0"}, "gps": {}},
        # Знаменник 0 (0/0 пишуть мануальні об'єктиви й редактори): значення немає, а не NaN, і GPS
        # з такою частиною координати не береться
        "exif_zero_den.jpg": {"exif": {}, "ifd": {0x9003: "2025:04:19 21:54:31", 0x9011: "+03:00", 0x829A: R(0, 0), 0x920A: R(5, 0)},
                              "gps": {1: "N", 2: (R(49), R(50), R(0, 0)), 3: "E", 4: (R(24), R(1), R(48)), 6: R(0, 0)}},
        # Лише висота 0/0 при справжніх координатах: місце з GPS, висота — за замовчуванням
        "exif_zero_alt.jpg": {"exif": {}, "ifd": {0x9003: "2025:04:19 21:54:31", 0x9011: "+03:00"},
                              "gps": {1: "N", 2: (R(49), R(50), R(23)), 3: "E", 4: (R(24), R(1), R(48)), 6: R(0, 0)}},
        # Дати, якої не буває: часу немає (strptime її відкидає; Date у TS переніс би на 1 березня)
        "exif_bad_date.jpg": {"exif": {}, "ifd": {0x9003: "2024:02:30 22:00:00", 0x9011: "+02:00"}, "gps": {}},
        "exif_hour24.jpg": {"exif": {}, "ifd": {0x9003: "2024:03:01 24:00:00"}, "gps": {}},
        "exif_leap_second.jpg": {"exif": {}, "ifd": {0x9003: "2024:12:31 23:59:60", 0x9011: "+00:00"}, "gps": {}},
        # Пояс від 24 год: недійсний, і час разом із ним не береться
        "exif_bad_offset.jpg": {"exif": {}, "ifd": {0x9003: "2024:03:01 22:00:00", 0x9011: "+24:00"}, "gps": {}},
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


def dng_frame(w: int = 37, h: int = 29, bits: int = 12, channels: int = 3) -> np.ndarray:
    """Кадр «неба» в цілих відліках сенсора: фон, шум, кілька зір; зелений канал найсильніший."""
    rng = np.random.default_rng(7)
    y, x = np.mgrid[0:h, 0:w]
    sky_ = 300 + rng.normal(0, 15, (h, w))
    for sx, sy, amp in [(5, 6, 3000), (30, 4, 1200), (18, 15, 2500), (9, 24, 600), (33, 25, 3400), (22, 9, 200)]:
        sky_ += amp * np.exp(-((x - sx) ** 2 + (y - sy) ** 2) / 2.2)
    gains = [0.6, 1.0, 0.8][:channels] if channels == 3 else [1.0]
    a = np.stack([sky_ * g for g in gains], axis=2)
    return np.clip(np.round(a), 0, 2 ** bits - 1).astype(np.uint16)


DNG_CASES = {
    # назва: параметри make_dng.write_linear_dng
    "none_strips_be": dict(compression="none", tile=None, big_endian=True, orientation=3, rational_levels=True,
                           black=[60, 64, 68], white=4095, neutral=[0.55, 1.0, 0.72], crop=((1, 2), (34, 25))),
    "deflate_tiles": dict(compression="deflate", tile=16, orientation=6, black=[64, 64, 64], white=4095,
                          neutral=[0.55, 1.0, 0.72]),
    "ljpeg_flat": dict(compression="ljpeg", tile=16, black=[64], white=4095),
    "ljpeg3_tiles": dict(compression="ljpeg3", tile=16, orientation=8, black=[64, 64, 64], white=4095,
                         neutral=[0.55, 1.0, 0.72], crop=((2, 0), (33, 29))),
    "jxl_tiles": dict(compression="jxl", tile=16, orientation=5, black=[64, 64, 64], white=4095,
                      neutral=[0.55, 1.0, 0.72], crop=((1, 1), (35, 27))),
    "jxl_lossy": dict(compression="jxl-lossy", tile=16, black=[64, 64, 64], white=4095, neutral=[0.55, 1.0, 0.72]),
    # Як Samsung Expert RAW: кадр в IFD0 однією смугою JPEG XL, мініатюра в SubIFD
    "jxl_samsung": dict(compression="jxl", tile=None, strip_rows=1000, main_in_ifd0=True, orientation=6,
                        black=[0] * 12, white=4095, neutral=[0.46, 1.0, 0.69]),
    "jxl_gray_strips": dict(compression="jxl", tile=None, orientation=2, black=[64], white=4095, channels=1),
    "no_levels": dict(compression="none", tile=16, orientation=7, crop=((2.5, 1.5), (31.5, 24.5))),
}


def dng_fixtures() -> dict:
    """Лінійні DNG і що з них читає сервер: gray (float32) і прев'ю (RGB) у base64."""
    d = HERE / "dng"
    d.mkdir(exist_ok=True)
    expected = {}
    for name, spec in DNG_CASES.items():
        spec = dict(spec)
        img = dng_frame(channels=spec.pop("channels", 3))
        exif = dict(time_local="2025:04:19 23:00:00", offset="+02:00", gps=(49.8397, 24.0297, 300), focal35=24) \
            if name == "jxl_tiles" else None
        path = d / f"{name}.dng"
        make_dng.write_linear_dng(path, img, bits=12, exif=exif, **spec)
        im = ingest.load_image(path)
        expected[name] = {
            "kind": im.kind, "width": im.gray.shape[1], "height": im.gray.shape[0],
            "gray": base64.b64encode(im.gray.astype("<f4").tobytes()).decode(),
            "preview": base64.b64encode(im.preview.tobytes()).decode(),
            "meta": im.meta.to_dict(),
        }
    make_dng.write_cfa_dng(d / "cfa.dng")
    rst = dng_frame(24, 16, channels=1)
    (d / "restart.ljp").write_bytes(make_dng.ljpeg_encode(rst, 12, predictor=4, restart_rows=4))
    expected["restart.ljp"] = {"width": 24, "height": 16, "data": base64.b64encode(rst.astype("<u2").tobytes()).decode()}
    return expected


def main() -> None:
    (HERE / "sky.json").write_text(json.dumps(sky_reference(), separators=(",", ":")), encoding="utf-8")
    (HERE / "exif.json").write_text(json.dumps(exif_fixtures(), indent=1, ensure_ascii=False), encoding="utf-8")
    size_fixtures()
    (HERE / "dng.json").write_text(json.dumps(dng_fixtures(), indent=1, ensure_ascii=False), encoding="utf-8")
    for p in sorted(HERE.iterdir()):
        if p.suffix in (".json", ".jpg"):
            print(f"{p.name}: {p.stat().st_size} Б")


if __name__ == "__main__":
    main()
