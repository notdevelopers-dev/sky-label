"""Налаштування через змінні середовища."""

import os
from dataclasses import dataclass
from pathlib import Path


def _float(name: str, default: float) -> float:
    return float(os.environ.get(name, default))


@dataclass(frozen=True)
class Config:
    # Де зберігаються задачі: оригінали, прев'ю, результати.
    data_dir: Path
    # Де лежать підготовлені під час збірки каталог зір і база tetra3rs.
    catalog_dir: Path
    host: str
    port: int
    max_upload_mb: int
    # Місце спостереження за замовчуванням, якщо в EXIF немає GPS
    # і користувач не передав координати.
    default_lat: float
    default_lon: float
    default_elevation_m: float
    # Скільки секунд дозволено astrometry.net на один кадр.
    astrometry_cpulimit_s: int
    # Зібраний фронтенд (index.html + assets/). У Docker його збирає entrypoint під час запуску.
    web_dir: Path
    # Найдовша обробка одного кадру, с: зависле декодування чи розв'язок не блокує чергу назавжди.
    job_timeout_s: float = 600
    # Найбільший кадр, мегапікселі: обробка бере ~40 байтів на піксель (120 Мп ≈ 5 ГБ пам'яті).
    max_megapixels: float = 120
    # Імена хоста, з якими приймаються запити (захист від DNS rebinding). Порожньо — лише localhost,
    # 127.0.0.1, [::1] та ASTRO_HOST; «*» — будь-які (за зворотним проксі, що сам перевіряє Host).
    allowed_hosts: tuple[str, ...] = ()


def load() -> Config:
    return Config(
        data_dir=Path(os.environ.get("ASTRO_DATA_DIR", "./data")),
        catalog_dir=Path(os.environ.get("ASTRO_CATALOG_DIR", "./catalog")),
        host=os.environ.get("ASTRO_HOST", "127.0.0.1"),
        port=int(os.environ.get("ASTRO_PORT", 8080)),
        max_upload_mb=int(os.environ.get("ASTRO_MAX_UPLOAD_MB", 300)),
        default_lat=_float("ASTRO_DEFAULT_LAT", 49.8397),    # Львів
        default_lon=_float("ASTRO_DEFAULT_LON", 24.0297),
        default_elevation_m=_float("ASTRO_DEFAULT_ELEVATION_M", 300),
        astrometry_cpulimit_s=int(os.environ.get("ASTRO_ASTROMETRY_CPULIMIT", 60)),
        web_dir=Path(os.environ.get("ASTRO_WEB_DIR", Path(__file__).parent.parent / "frontend" / "dist")),
        job_timeout_s=_float("ASTRO_JOB_TIMEOUT_S", 600),
        max_megapixels=_float("ASTRO_MAX_MEGAPIXELS", 120),
        allowed_hosts=tuple(h.strip().lower() for h in os.environ.get("ASTRO_ALLOWED_HOSTS", "").split(",") if h.strip()),
    )
