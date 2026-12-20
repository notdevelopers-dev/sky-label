"""Готує дані для статичної версії сторінки (усе рахується в браузері).

Бере каталог, уже зібраний prepare_data.py, і пише в --out:
- stars.bin — зорі до 8m: заголовок (кількість), далі масиви float32 ra, dec, pmra, pmdec, mag
  і int32 hip, hr (little-endian);
- names.json — назви й позначення зір до LABEL_MAG (лише їх підписують на кадрі);
- constellations.json — відрізки ліній сузір'їв (індекси в stars.bin);
- tetra3.db — менша база шаблонів, ніж для сервера: поле 10–90°, зорі до 6m (~23 МБ, gzip ~16 МБ
  проти 82/60 МБ). Перевірено check_accuracy.py: усі 16 випадків у межах порогів.
  Поле вже за 10° (сильний зум) з нею не розв'язується;
- SOURCES.txt і LICENSE-d3-celestial.txt — звідки дані й ліцензії;
- manifest.json — версія tetra3rs, якою зібрано tetra3.db, кількість зір каталогу, поле зору бази tetra3, хеш і розмір кожного файлу. Сторінка бере дані за адресами з хешем
  (`tetra3.db.gz?v=<хеш>`) і тримає їх у Cache Storage браузера, доки хеш не зміниться.
  Вміст звіряється з хешем (для .gz — ще й з raw_sha256 розпакованого, якщо хостинг розпакував сам).

stars.bin і tetra3.db лежать стиснутими (.gz) і розпаковуються в браузері: так перше
відкриття займає ~17 МБ навіть на хостингу, який сам не стискає двійкові файли (інакше ~24 МБ).

    python scripts/prepare_web_data.py --catalog ./catalog --out frontend/static-public/data
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import shutil
import struct
import time
from pathlib import Path

import numpy as np

LABEL_MAG = 6.5
T3_MIN_FOV, T3_MAX_FOV, T3_MAG = 10.0, 90.0, 6.0


def write_stars(z, out: Path) -> int:
    n = int(z["ra"].size)
    with open(out / "stars.bin", "wb") as f:
        f.write(struct.pack("<I", n))
        for k in ("ra", "dec", "pmra", "pmdec", "mag"):
            f.write(np.asarray(z[k], dtype="<f4").tobytes())
        for k in ("hip", "hr"):
            f.write(np.asarray(z[k], dtype="<i4").tobytes())
    names = {}
    for i in np.nonzero(z["mag"] <= LABEL_MAG)[0]:
        row = [str(z[k][i]) for k in ("proper", "bayer", "flam", "con")]
        if any(row):
            names[int(i)] = row
    (out / "names.json").write_text(json.dumps(names, ensure_ascii=False, separators=(",", ":")),
                                    encoding="utf-8")
    return n


def write_lines(z, out: Path) -> int:
    data = {"con": z["con"].tolist(), "a": z["a"].tolist(), "b": z["b"].tolist()}
    (out / "constellations.json").write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
    return len(data["con"])


WASM_CARGO = Path(__file__).resolve().parent.parent / "wasm" / "tetra3-web" / "Cargo.toml"


def tetra3_version() -> str:
    """Версія tetra3rs, якою пишеться tetra3.db. Має збігатися з tetra3 у WASM-модулі сторінки:
    інший формат бази модуль не прочитає (або прочитає неправильно)."""
    import importlib.metadata
    import re

    have = importlib.metadata.version("tetra3rs")
    m = re.search(r'^tetra3\s*=\s*"=?([0-9.]+)"', WASM_CARGO.read_text(encoding="utf-8"), re.M)
    if m and m.group(1) != have:
        raise SystemExit(f"tetra3rs {have}, а WASM-модуль зібрано з tetra3 {m.group(1)} ({WASM_CARGO}): "
                         "встановіть ту саму версію tetra3rs або перезберіть WASM (wasm/tetra3-web/build.sh)")
    return have


def build_tetra3_db(out: Path) -> None:
    import tetra3rs

    db = tetra3rs.SolverDatabase.generate_from_gaia(
        max_fov_deg=T3_MAX_FOV, min_fov_deg=T3_MIN_FOV, star_max_magnitude=T3_MAG
    )
    db.save_to_file(str(out / "tetra3.db"))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--catalog", type=Path, required=True, help="тека з stars.npz і constellations.npz")
    ap.add_argument("--out", type=Path, default=Path("frontend/static-public/data"))
    args = ap.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)

    with np.load(args.catalog / "stars.npz") as z:
        n = write_stars(z, args.out)
    with np.load(args.catalog / "constellations.npz") as z:
        n_seg = write_lines(z, args.out)
    print(f"stars.bin: {n} зір; constellations.json: {n_seg} відрізків")
    for name in ("LICENSE-d3-celestial.txt",):
        if (args.catalog / name).is_file():
            shutil.copy(args.catalog / name, args.out / name)

    version = tetra3_version()  # до довгих кроків: невідповідність версій видно одразу
    t = time.time()
    build_tetra3_db(args.out)
    size = (args.out / "tetra3.db").stat().st_size / 1e6
    print(f"tetra3.db: поле {T3_MIN_FOV:g}–{T3_MAX_FOV:g}°, зорі до {T3_MAG:g}m, "
          f"{size:.1f} МБ ({time.time() - t:.1f} с)")

    (args.out / "SOURCES.txt").write_text(
        "stars.bin, names.json — з HYG Database v4.1 (David Nash, astronexus), CC BY-SA 4.0\n"
        "  https://creativecommons.org/licenses/by-sa/4.0/\n"
        "  Змінено: лише зорі до 8m і потрібні поля, власний формат. Поширюються на умовах CC BY-SA 4.0.\n"
        "constellations.json — лінії сузір'їв з d3-celestial, (c) 2015 Olaf Frohn, BSD 3-Clause "
        "(див. LICENSE-d3-celestial.txt)\n"
        "  Змінено: вершини прив'язано до зір HYG.\n"
        "tetra3.db — згенеровано tetra3rs з каталогів Gaia DR3 (Credit: ESA, Gaia DPAC) і\n"
        "  Hipparcos 2 (Credit: ESA), пакет gaia-catalog. https://creativecommons.org/licenses/by-nc/3.0/igo/\n"
        "  Поширюється на умовах CC BY-NC 3.0 IGO: лише некомерційне використання; на комерційне\n"
        "  потрібен дозвіл ESA (data.licences@esa.int).\n"
        "Повні тексти й подяка ESA — licenses.txt поруч із сайтом.\n",
        encoding="utf-8",
    )
    write_manifest(args.out, version, n)


GZIPPED = ("stars.bin", "tetra3.db")


def write_manifest(out: Path, tetra3: str, n_stars: int) -> None:
    files = {}
    for name in ("stars.bin", "names.json", "constellations.json", "tetra3.db"):
        data = (out / name).read_bytes()
        entry = {"bytes": len(data)}
        if name in GZIPPED:
            # Хостинг може віддати .gz із Content-Encoding: gzip, і браузер отримає вже розпаковані байти
            entry["raw_sha256"] = hashlib.sha256(data).hexdigest()[:16]
            packed = gzip.compress(data, compresslevel=9, mtime=0)
            (out / (name + ".gz")).write_bytes(packed)
            (out / name).unlink()
            data, entry["gz"], entry["gz_bytes"] = packed, True, len(packed)
        entry["sha256"] = hashlib.sha256(data).hexdigest()[:16]
        files[name] = entry
    # catalog_stars показує заголовок сторінки без запуску рушія; tetra3_fov_deg обмежує перебір поля зору
    manifest = {"tetra3": tetra3, "catalog_stars": n_stars, "tetra3_fov_deg": [T3_MIN_FOV, T3_MAX_FOV], "files": files}
    (out / "manifest.json").write_text(json.dumps(manifest, indent=1), encoding="utf-8")
    sent = sum(f.get("gz_bytes", f["bytes"]) for f in files.values())
    print(f"manifest.json: {sum(f['bytes'] for f in files.values()) / 1e6:.1f} МБ даних, мережею — {sent / 1e6:.1f} МБ")


if __name__ == "__main__":
    main()
