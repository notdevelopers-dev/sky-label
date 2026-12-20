"""Порівнює result.json сервера (Python) і статичної версії (TS-рушій у Node) на тих самих фото.

Кожне фото обробляє sky_label.pipeline.process, а потім frontend/scripts/process-file.mts — з тими
самими пікселями (їх декодує PIL, як на сервері) і тими самими параметрами. Лінійні DNG TS-рушій
декодує сам (dng.ts, jxl.wasm), тож для них звіряється й читання файлу. Порівнюються
розв'язок, зорі, тіла Сонячної системи, горизонт, лінії сузір'їв, знахідки й попередження;
допуски — у константах нижче. Код виходу 1, якщо щось розходиться.

Фото: кілька синтетичних кадрів (з EXIF і без, JPG/PNG і DNG) і, якщо задано PARITY_PHOTOS,
усі JPG/PNG/DNG з цієї теки. Параметри для фото можна покласти поруч у <фото>.json, напр. {"time": "…", "lat": 49.8}.
PARITY_DUMP=<тека> зберігає обидва результати кожного фото для розбору.

    ASTRO_CATALOG_DIR=./catalog python scripts/check_parity.py
    PARITY_PHOTOS=~/sky ASTRO_CATALOG_DIR=./catalog python scripts/check_parity.py

Потрібні: каталог (ASTRO_CATALOG_DIR), дані статичної версії з того самого каталогу
(scripts/prepare_web_data.py) і `npm ci` у frontend.
"""

from __future__ import annotations

import json
import math
import os
import subprocess
import sys
import tempfile
import warnings
from datetime import datetime
from fractions import Fraction
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps
from PIL.TiffImagePlugin import IFDRational

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts"))
import check_accuracy as ca  # noqa: E402
import make_dng  # noqa: E402
from sky_label import catalog, config, pipeline  # noqa: E402
from sky_label.server import _parse_params  # noqa: E402

# Допуски. Пікселі однакові, тож знахідки мають збігатися майже точно; розв'язки — до округлення
# й порядку додавань; ефемериди різні (DE421 проти astronomy-engine) — до ~20″.
DET_PX = 0.011            # знахідки: координати округлено до 0,01 px
CENTER_ARCSEC = 1.0
SCALE_ARCSEC = 0.01
FOV_DEG = 0.005
UP_DEG = 0.02
RMS_REL = 0.05            # rms/median/p90 залишків — відносно
MATCHED_REL = 0.02
STAR_PX = 0.1
ALT_DEG = 0.01            # висоти/азимути зір: skyfield і astronomy-engine розходяться до ~20″ (нутація, аберація)
BODY_ARCSEC = 30.0        # тіла: різні ефемериди
BODY_ALT_DEG = 0.02
HORIZON_DEG = 0.02
ZENITH_DIR_DEG = 0.3      # у Python центр кадру й напрям на зеніт рахуються різними перетвореннями (~18″)
LINE_PX = 0.5
EDGE_PX = 1.5             # зорі/точки біля краю кадру можуть бути лише в одному з результатів


def exif_bytes(time_local: str | None, offset: str | None, gps: tuple[float, float, float] | None,
               focal35: int | None) -> bytes:
    ex = Image.Exif()
    ex[0x010F], ex[0x0110] = "TestCam", "Parity"
    sub = ex.get_ifd(0x8769)
    if time_local:
        sub[0x9003] = time_local
        if offset:
            sub[0x9011] = offset
    sub[0x829A] = IFDRational(Fraction(10))
    sub[0x8827] = 1600
    if focal35:
        sub[0xA405] = focal35
    if gps:
        lat, lon, elev = gps

        def dms(v: float):
            v = abs(v)
            d = int(v)
            m = int((v - d) * 60)
            s = (v - d - m / 60) * 3600
            return (IFDRational(Fraction(d)), IFDRational(Fraction(m)), IFDRational(Fraction(round(s * 1000), 1000)))

        g = ex.get_ifd(0x8825)
        g[1], g[2] = ("N" if lat >= 0 else "S"), dms(lat)
        g[3], g[4] = ("E" if lon >= 0 else "W"), dms(lon)
        g[5], g[6] = 0, IFDRational(Fraction(round(elev)))
    return ex.tobytes()


def synthetic(tmp: Path) -> list[tuple[str, Path, dict]]:
    cat = catalog.load(config.load().catalog_dir)
    ra, dec = cat.positions_at(ca.EPOCH)
    out = []
    cases = [
        # назва, дисторсія, маска, формат, EXIF, параметри форми
        ("хвиляста, EXIF час+GPS", "wavy", "full", "jpg",
         dict(time_local="2025:04:19 23:00:00", offset="+02:00", gps=(49.8397, 24.0297, 300), focal35=24), {}),
        ("бочка, PNG, час і місце з форми", "barrel", "half", "png", None,
         {"time": "2025-04-19T22:10:00+00:00", "lat": "-33.92", "lon": "18.42", "elevation_m": "20"}),
        ("вузьке поле, час без поясу", "tele", "full", "jpg",
         dict(time_local="2025:04:20 01:30:00", offset=None, gps=None, focal35=None), {"fallback_lat": "50.45", "fallback_lon": "30.52"}),
        ("без дисторсії, звичне місце", "plain", "quarter", "jpg",
         dict(time_local="2025:04:19 22:00:00", offset="+00:00", gps=None, focal35=None),
         {"fallback_lat": "50.45", "fallback_lon": "30.52", "fov_deg": "60"}),
    ]
    for name, kind, mask, fmt, exif, params in cases:
        g = ca.render(ca.make_truth(kind), cat, ra, dec, 6.5)
        if mask in ("half", "quarter"):
            g[ca.H // 2:] = 40
        if mask == "quarter":
            g[:, ca.W // 2:] = 40
        im = Image.fromarray(np.round(g).astype(np.uint8)).convert("RGB")
        path = tmp / f"{kind}-{mask}.{fmt}"
        if fmt == "jpg":
            im.save(path, "JPEG", quality=95, exif=exif_bytes(**exif) if exif else b"")
        else:
            im.save(path, "PNG")
        out.append((name, path, params))

    # Лінійні DNG: як Samsung Expert RAW (кадр у IFD0, одна смуга JPEG XL, поворот 6) і як ProRAW
    # (плитки lossless JPEG, кадр у SubIFD, обрізання, рівні чорного й білого)
    dng_cases = [
        ("DNG: JPEG XL одною смугою, поворот 6", "wavy",
         dict(compression="jxl", tile=None, strip_rows=1 << 16, orientation=6, main_in_ifd0=True),
         dict(time_local="2025:04:19 23:00:00", offset="+02:00", gps=(49.8397, 24.0297, 300), focal35=24), {}),
        ("DNG: lossless JPEG плитками, обрізання", "barrel",
         dict(compression="ljpeg", tile=256, bits=12, black=[256, 256, 256], white=4095, crop=((8, 6), (2980, 3986))),
         # Підказка поля потрібна: без неї на цьому кадрі 59×74° tetra3rs і tetra3 (WASM) дають різні грубі
         # початкові розв'язки, і уточнення розходяться (див. IDEAS.md) — а тут перевіряється читання DNG
         None, {"time": "2025-04-19T22:10:00+00:00", "lat": "-33.92", "lon": "18.42", "fov_deg": "58.6"}),
    ]
    gains = np.array([0.55, 1.0, 0.75])
    for name, kind, spec, exif, params in dng_cases:
        g = ca.render(ca.make_truth(kind), cat, ra, dec, 6.5)  # 0…255, як 8-бітний кадр
        bits = spec.pop("bits", 16)
        black = spec.get("black", [0])[0]
        top = 2 ** bits - 1
        lin = black + g[:, :, None] / 255 * (top - black) * gains
        img = np.clip(np.round(lin), 0, top).astype(np.uint16)
        if spec.get("orientation") == 6:
            img = np.ascontiguousarray(np.rot90(img, 1))  # сенсор «лежить»; Orientation = 6 повертає назад
        path = tmp / f"{kind}-{spec['compression']}.dng"
        make_dng.write_linear_dng(path, img, bits=bits, neutral=list(gains), exif=exif, **spec)
        out.append((name, path, params))
    return out


def user_photos() -> list[tuple[str, Path, dict]]:
    d = os.environ.get("PARITY_PHOTOS")
    if not d:
        return []
    out = []
    for p in sorted(Path(d).expanduser().iterdir()):
        if p.suffix.lower() in (".jpg", ".jpeg", ".png", ".dng"):
            side = p.with_name(p.name + ".json")
            params = json.loads(side.read_text()) if side.exists() else {}
            out.append((p.name, p, {k: str(v) for k, v in params.items()}))
    return out


def run_python(path: Path, params: dict, tmp: Path) -> dict:
    p = _parse_params(params)
    ov = pipeline.Overrides(
        time_utc=datetime.fromisoformat(p["time"]) if p.get("time") else None,
        lat=p.get("lat"), lon=p.get("lon"), elevation_m=p.get("elevation_m"), fov_deg=p.get("fov_deg"),
        fallback_lat=p.get("fallback_lat"), fallback_lon=p.get("fallback_lon"),
        fallback_elevation_m=p.get("fallback_elevation_m"),
    )
    return json.loads(json.dumps(pipeline.process(path, tmp / "preview.jpg", config.load(), ov)))


def run_ts(path: Path, params: dict, tmp: Path) -> dict:
    if path.suffix.lower() == ".dng":
        job = {"file": str(path), "params": params}
    else:
        with Image.open(path) as im:
            rgb = np.asarray(ImageOps.exif_transpose(im).convert("RGB"))
        (tmp / "frame.rgb").write_bytes(np.ascontiguousarray(rgb).tobytes())
        job = {"file": str(path), "rgb": str(tmp / "frame.rgb"), "W": rgb.shape[1], "H": rgb.shape[0], "params": params}
    (tmp / "job.json").write_text(json.dumps(job))
    subprocess.run(["npx", "tsx", "scripts/process-file.mts", str(tmp / "job.json"), str(tmp / "out.json")],
                   check=True, cwd=ROOT / "frontend")
    return json.loads((tmp / "out.json").read_text())


class Diff:
    def __init__(self) -> None:
        self.errors: list[str] = []
        self.worst: dict[str, float] = {}

    def num(self, what: str, a, b, tol: float, scale: float = 1.0) -> None:
        if a is None or b is None:
            if a is not b:
                self.errors.append(f"{what}: {a} ≠ {b}")
            return
        d = abs(a - b) * scale
        self.worst[what] = max(self.worst.get(what, 0.0), d)
        if not d <= tol:
            self.errors.append(f"{what}: {a} ≠ {b} (різниця {d:.4g}, допуск {tol})")

    def eq(self, what: str, a, b) -> None:
        if a != b:
            self.errors.append(f"{what}: {a!r} ≠ {b!r}")


def near_edge(x: float, y: float, W: int, H: int) -> bool:
    return min(x, y, W - 1 - x, H - 1 - y) < EDGE_PX


def angle_diff(a: float, b: float) -> float:
    return abs((a - b + 180) % 360 - 180)


def compare(py: dict, ts: dict) -> Diff:
    d = Diff()
    W, H = py["image"]["width"], py["image"]["height"]
    d.eq("image", py["image"], ts["image"])
    po, to = py["observation"], ts["observation"]
    for k in ("time_utc", "time_source"):
        d.eq(f"observation.{k}", po[k], to[k])
    if po["time_utc"] and to["time_utc"]:
        d.num("observation.time_utc, с", datetime.fromisoformat(po["time_utc"]).timestamp(),
              datetime.fromisoformat(to["time_utc"]).timestamp(), 0.001)
    d.eq("observation.location.source", po["location"]["source"], to["location"]["source"])
    for k in ("lat", "lon", "elevation_m"):
        d.num(f"observation.location.{k}", po["location"][k], to["location"][k], 1e-4)
    for k, v in po["camera"].items():
        if isinstance(v, float) or isinstance(to["camera"].get(k), float):
            d.num(f"camera.{k}", v, to["camera"].get(k), 1e-6)
        elif k != "time_utc":
            d.eq(f"camera.{k}", v, to["camera"].get(k))
    d.eq("warnings", py["warnings"], ts["warnings"])

    pd, td = py["detections"], ts["detections"]
    d.eq("кількість знахідок", len(pd), len(td))
    # Порядок — за потоком; рівні потоки можуть стати в іншому порядку, тож пари шукаємо за місцем
    if pd and td:
        tx = np.array([b[:2] for b in td])
        moved = 0
        for i, a in enumerate(pd):
            j = int(np.argmin(np.hypot(tx[:, 0] - a[0], tx[:, 1] - a[1])))
            b = td[j]
            moved += j != i
            d.num("знахідки, px", math.hypot(a[0] - b[0], a[1] - b[1]), 0, DET_PX)
            d.num("знахідки, потік (відн.)", a[2], b[2], 1e-3, 1 / max(abs(a[2]), 1e-9))
        d.worst["знахідки не на своєму місці в списку"] = moved

    d.eq("solved", py["solved"], ts["solved"])
    if not (py["solved"] and ts["solved"]):
        return d
    ps, tsol = py["solution"], ts["solution"]
    c1, c2 = ps["center"], tsol["center"]
    d.num("центр, ″", math.hypot((c1["ra_deg"] - c2["ra_deg"]) * math.cos(math.radians(c1["dec_deg"])),
                                 c1["dec_deg"] - c2["dec_deg"]) * 3600, 0, CENTER_ARCSEC)
    d.num("масштаб, ″/px", ps["scale_arcsec_per_px"], tsol["scale_arcsec_per_px"], SCALE_ARCSEC)
    for i in range(2):
        d.num(f"fov[{i}], °", ps["fov_deg"][i], tsol["fov_deg"][i], FOV_DEG)
    d.num("кут «вгору», °", angle_diff(ps["up_position_angle_deg"], tsol["up_position_angle_deg"]), 0, UP_DEG)
    d.num("зір у підгонці (відн.)", ps["matched_stars"], tsol["matched_stars"], MATCHED_REL, 1 / ps["matched_stars"])
    for k in ("rms", "median", "p90"):
        a, b = ps["residual_arcsec"][k], tsol["residual_arcsec"][k]
        d.num(f"залишки {k} (відн.)", a, b, RMS_REL, 1 / max(a, 0.5))
    d.eq("модель дисторсії", ps["distortion"]["model"], tsol["distortion"]["model"])
    d.eq("порядок SIP", ps["sip_order"], tsol["sip_order"])

    def key(s: dict):
        return s.get("hip") or s.get("hr") or s.get("name")

    pstars, tstars = {key(s): s for s in py["stars"]}, {key(s): s for s in ts["stars"]}
    for k in pstars.keys() ^ tstars.keys():
        s = pstars.get(k) or tstars[k]
        if not near_edge(s["x"], s["y"], W, H):
            d.errors.append(f"зоря {s.get('name')} (HIP {s.get('hip')}) лише в {'Python' if k in pstars else 'TS'}")
    for k in pstars.keys() & tstars.keys():
        a, b = pstars[k], tstars[k]
        for f in ("name", "designation", "constellation", "mag"):
            d.eq(f"зоря {k}.{f}", a.get(f), b.get(f))
        d.num("зорі, px", math.hypot(a["x"] - b["x"], a["y"] - b["y"]), 0, STAR_PX)
        d.eq(f"зоря {k}: є знахідка", a["detection"] is None, b["detection"] is None)
        if a["detection"] and b["detection"]:
            d.eq(f"зоря {k}: in_fit", a["detection"]["in_fit"], b["detection"]["in_fit"])
        if "alt_deg" in a or "alt_deg" in b:
            d.num("зорі, висота °", a.get("alt_deg"), b.get("alt_deg"), ALT_DEG)
            d.num("зорі, висота з рефракцією °", a.get("alt_refracted_deg"), b.get("alt_refracted_deg"), ALT_DEG)
            if a.get("az_deg") is not None and b.get("az_deg") is not None:
                d.num("зорі, азимут·cos h °", angle_diff(a["az_deg"], b["az_deg"]), 0, ALT_DEG,
                      math.cos(math.radians(a["alt_deg"])))

    pb, tb = {b["name"]: b for b in py["bodies"]}, {b["name"]: b for b in ts["bodies"]}
    for k in pb.keys() ^ tb.keys():
        b = pb.get(k) or tb[k]
        if not near_edge(b["x"], b["y"], W, H):
            d.errors.append(f"тіло {k} лише в {'Python' if k in pb else 'TS'}")
    scale = ps["scale_arcsec_per_px"]
    for k in pb.keys() & tb.keys():
        a, b = pb[k], tb[k]
        d.num("тіла, ″", math.hypot(a["x"] - b["x"], a["y"] - b["y"]) * scale, 0, BODY_ARCSEC * (1.5 if k == "moon" else 1))
        d.num("тіла, висота °", a["alt_deg"], b["alt_deg"], BODY_ALT_DEG)

    ph, th = py["horizontal"], ts["horizontal"]
    d.eq("є горизонт", ph is None, th is None)
    if ph and th:
        d.num("горизонт: висота центру °", ph["center"]["alt_deg"], th["center"]["alt_deg"], HORIZON_DEG)
        d.num("горизонт: азимут центру·cos h °", angle_diff(ph["center"]["az_deg"], th["center"]["az_deg"]), 0, HORIZON_DEG,
              math.cos(math.radians(ph["center"]["alt_deg"])))
        for i in range(2):
            d.num(f"горизонт: межа висот [{i}] °", ph["alt_range_deg"][i], th["alt_range_deg"][i], HORIZON_DEG)
        d.num("горизонт: напрям на зеніт °", angle_diff(ph["zenith_direction_deg"], th["zenith_direction_deg"]), 0, ZENITH_DIR_DEG)
        d.eq("горизонт: лінії сітки", sorted((g["kind"], g["value"]) for g in ph["grid"]),
             sorted((g["kind"], g["value"]) for g in th["grid"]))

    pc, tc = {c["id"]: c for c in py["constellations"]}, {c["id"]: c for c in ts["constellations"]}
    d.eq("сузір'я", sorted(pc), sorted(tc))
    for k in pc.keys() & tc.keys():
        a = [p for line in pc[k]["lines"] for p in (line[0], line[-1])]
        b = [p for line in tc[k]["lines"] for p in (line[0], line[-1])]
        if len(a) != len(b):
            d.errors.append(f"сузір'я {k}: {len(a) // 2} ліній ≠ {len(b) // 2}")
            continue
        for p, q in zip(a, b):
            d.num("лінії сузір'їв, px", math.hypot(p[0] - q[0], p[1] - q[1]), 0, LINE_PX)
    return d


def main() -> int:
    warnings.filterwarnings("ignore")
    failed = 0
    with tempfile.TemporaryDirectory(prefix="skylabel-parity-") as tmp:
        tmp = Path(tmp)
        for name, path, params in synthetic(tmp) + user_photos():
            py = run_python(path, params, tmp)
            ts = run_ts(path, params, tmp)
            d = compare(py, ts)
            if os.environ.get("PARITY_DUMP"):
                dump = Path(os.environ["PARITY_DUMP"])
                dump.mkdir(parents=True, exist_ok=True)
                (dump / f"{path.stem}.py.json").write_text(json.dumps(py, ensure_ascii=False))
                (dump / f"{path.stem}.ts.json").write_text(json.dumps(ts, ensure_ascii=False))
            solved = py["solved"] and ts["solved"]
            info = (f"{py['solution']['matched_stars']}/{ts['solution']['matched_stars']} зір, "
                    f"rms {py['solution']['residual_arcsec']['rms']}/{ts['solution']['residual_arcsec']['rms']}″"
                    if solved else f"solved {py['solved']}/{ts['solved']}")
            print(f"{'✓' if not d.errors else '✗'} {name}: {info}")
            worst = ", ".join(f"{k} {v:.3g}" for k, v in d.worst.items() if "відн." not in k and v > 0)
            if worst:
                print(f"    найбільші різниці: {worst}")
            for e in d.errors[:15]:
                print(f"    {e}")
            if len(d.errors) > 15:
                print(f"    … ще {len(d.errors) - 15}")
            failed += bool(d.errors)
    print("результати збігаються" if not failed else f"розбіжності у {failed} фото")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
