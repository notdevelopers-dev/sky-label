"""Те саме, що check_accuracy.py, але для TS-рушія статичної версії (frontend/src/engine).

Кадри, «правду» й пороги бере з check_accuracy.py, а розв'язує кожен кадр
frontend/scripts/check-frame.mts у Node (tetra3 — той самий WASM, що й у браузері).
Потрібні: каталог (ASTRO_CATALOG_DIR), дані статичної версії (scripts/prepare_web_data.py)
і `npm ci` у frontend.

    ASTRO_CATALOG_DIR=./catalog python scripts/check_accuracy_web.py
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import warnings
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts"))
import check_accuracy as ca  # noqa: E402
from sky_label import catalog, config, projection  # noqa: E402


def main() -> int:
    warnings.filterwarnings("ignore")
    cat = catalog.load(config.load().catalog_dir)
    ra, dec = cat.positions_at(ca.EPOCH)
    W, H = ca.W, ca.H
    xs, ys = np.meshgrid(np.linspace(0, W - 1, 31), np.linspace(0, H - 1, 41))
    failed = 0
    print(f"{'дисторсія':<16} {'зорі':<16} {'медіана':>8} {'95 %':>8} {'макс':>8}  модель")
    with tempfile.TemporaryDirectory(prefix="skylabel-web-") as tmp:
        tmp = Path(tmp)
        for kind in ("plain", "barrel", "wavy", "tele"):
            truth = ca.make_truth(kind)
            hint = truth.pixel_to_world(0, H / 2).separation(truth.pixel_to_world(W - 1, H / 2)).deg
            g_ra, g_dec = truth.all_pix2world(xs.ravel(), ys.ravel(), 0)
            grid = np.column_stack([xs.ravel(), ys.ravel(), g_ra, g_dec]).tolist()
            base = ca.render(truth, cat, ra, dec, 6.5)
            for mask in ("full", "half", "quarter", "bright"):
                g = ca.render(truth, cat, ra, dec, 3.8) if mask == "bright" else base.copy()
                if mask in ("half", "quarter"):
                    g[H // 2:] = 40
                if mask == "quarter":
                    g[:, W // 2:] = 40
                g.astype("<f4").tofile(tmp / "frame.f32")
                job = {"image": str(tmp / "frame.f32"), "W": W, "H": H, "hint": hint, "epoch": ca.EPOCH,
                       "scale": projection.pixel_scale_deg(truth), "grid": grid}
                (tmp / "job.json").write_text(json.dumps(job))
                subprocess.run(["npx", "tsx", "scripts/check-frame.mts", str(tmp / "job.json"), str(tmp / "out.json")],
                               check=True, cwd=ROOT / "frontend")
                r = json.loads((tmp / "out.json").read_text())
                lim = ca.LIMITS[(kind, mask)]
                if not r["solved"]:
                    failed += 1
                    print(f"{ca.TRUTH_UA[kind]:<16} {ca.MASK_UA[mask]:<16} НЕ РОЗВ'ЯЗАНО  ✗")
                    continue
                e = np.array(r["err"])
                med, p95 = float(np.median(e)), float(np.percentile(e, 95))
                ok = med <= lim[0] and p95 <= lim[1]
                failed += not ok
                print(f"{ca.TRUTH_UA[kind]:<16} {ca.MASK_UA[mask]:<16} {med:8.2f} {p95:8.2f} {e.max():8.2f}  "
                      f"{r['model']} {r['seconds']:.1f} с {'✓' if ok else f'✗ поріг {lim}'}", flush=True)
    print("усе в межах порогів" if not failed else f"поза порогами: {failed}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
