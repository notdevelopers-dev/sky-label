"""Синтетичне нічне фото з EXIF (час і GPS) для e2e-тестів статичної версії.

Кадр — той самий, що «хвиляста, EXIF час+GPS» у scripts/check_parity.py. Поруч пишеться той самий
кадр як лінійний DNG у розкладці Samsung Expert RAW (кадр в IFD0 однією смугою втратного JPEG XL,
сенсор «лежить», Orientation = 6). Потрібен каталог (ASTRO_CATALOG_DIR).

    ASTRO_CATALOG_DIR=./catalog python frontend/tests/e2e/make_photo.py frontend/tests/e2e/.photo/sky.jpg
"""

import sys
import warnings
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts"))
import check_accuracy as ca  # noqa: E402
import make_dng  # noqa: E402
from check_parity import exif_bytes  # noqa: E402
from sky_label import catalog, config  # noqa: E402

warnings.filterwarnings("ignore")
out = Path(sys.argv[1])
out.parent.mkdir(parents=True, exist_ok=True)
cat = catalog.load(config.load().catalog_dir)
ra, dec = cat.positions_at(ca.EPOCH)
g = ca.render(ca.make_truth("wavy"), cat, ra, dec, 6.5)
Image.fromarray(np.round(g).astype(np.uint8)).convert("RGB").save(
    out, "JPEG", quality=90,
    exif=exif_bytes("2025:04:19 23:00:00", "+02:00", (49.8397, 24.0297, 300), 24))
print(out, out.stat().st_size // 1024, "КБ")

gains = np.array([0.46, 1.0, 0.69])  # зелений канал сенсора найсильніший, як у справжніх DNG
lin = np.clip(np.round(g[:, :, None] / 255 * 65535 * gains), 0, 65535).astype(np.uint16)
dng = out.with_suffix(".dng")
make_dng.write_linear_dng(dng, np.ascontiguousarray(np.rot90(lin, 1)), bits=16, compression="jxl-lossy", tile=None,
                          strip_rows=1 << 16, main_in_ifd0=True, orientation=6, black=[0] * 12, white=65535,
                          neutral=list(gains), exif=dict(time_local="2025:04:19 23:00:00", offset="+02:00",
                                                         gps=(49.8397, 24.0297, 300), focal35=24))
print(dng, dng.stat().st_size // 1024, "КБ")
