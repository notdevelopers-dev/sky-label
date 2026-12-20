"""HTTP API (aiohttp).

    GET    /api/health                стан сервісу: розв'язувачі, каталог
    POST   /api/jobs                  завантажити фото (multipart), отримати id задачі
    GET    /api/jobs                  список задач
    GET    /api/jobs/{id}             статус і, коли готово, результат
    GET    /api/jobs/{id}/preview     прев'ю (JPEG) у тих самих піксельних координатах
    GET    /api/jobs/{id}/thumb       мініатюра для списку (JPEG, до 320 px)
    GET    /api/jobs/{id}/original    завантажений оригінал
    DELETE /api/jobs/{id}             видалити задачу
    POST   /api/jobs/{id}/observation новий час і/або місце для готового кадру (JSON),
                                      небо перераховується без повторного розпізнавання

Поля форми POST /api/jobs:
    file          фото (обов'язково): JPG/PNG/TIFF/HEIC або RAW/DNG
    time          час зйомки ISO 8601 з часовим поясом, напр. 2024-11-01T22:30:01+02:00
    lat, lon      координати місця зйомки в градусах
    elevation_m   висота над рівнем моря, м
    fov_deg       підказка: горизонтальне поле зору, градуси
    fallback_lat, fallback_lon, fallback_elevation_m
                  «звичне місце»: береться, лише якщо в EXIF немає GPS
"""

from __future__ import annotations

import asyncio
import functools
import json
import logging
import math
import re
import shutil
from dataclasses import asdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

from aiohttp import web

from . import __version__, catalog, pipeline, sky, solve
from .config import Config
from .ingest import RAW_EXTENSIONS
from .jobs import DONE, JobManager

log = logging.getLogger(__name__)

RASTER_EXTENSIONS = {".jpg", ".jpeg", ".png", ".tif", ".tiff", ".webp", ".heic", ".heif", ".bmp"}
ALLOWED_EXTENSIONS = RASTER_EXTENSIONS | RAW_EXTENSIONS
JOB_ID = r"{id:[0-9a-f]{32}}"
_dumps = functools.partial(json.dumps, ensure_ascii=False)

CFG = web.AppKey("cfg", Config)
JOBS = web.AppKey("jobs", JobManager)
ALLOWED = web.AppKey("allowed_hosts", object)


class BadRequest(Exception):
    pass


async def _off_loop(fn, *args):
    return await asyncio.get_running_loop().run_in_executor(None, functools.partial(fn, *args))


def _json(data, status: int = 200) -> web.Response:
    return web.json_response(data, status=status, dumps=_dumps)


def _error(status: int, message: str) -> web.Response:
    return _json({"error": message}, status=status)


def _job_json(job, with_result: dict | None = None) -> dict:
    d = asdict(job)
    base = f"/api/jobs/{job.id}"
    d["links"] = {"self": base, "preview": f"{base}/preview", "thumb": f"{base}/thumb", "original": f"{base}/original"}
    if with_result is not None:
        d["result"] = with_result
    return d


# ---------------------------------------------------------------- параметри


# Числа й час розбираються однаково тут і в статичній версії (frontend/src/engine/params.ts):
# власні регулярні вирази замість float() і datetime.fromisoformat, які приймають більше
# («1_000», «nan», «2024-W01»), ніж уміє JavaScript. Спільні випадки — tests/params_cases.json.
_NUMBER = re.compile(r"[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:[eE][+-]?\d+)?")
_TIME = re.compile(r"(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d)(?:[.,](\d+))?)?\s*(Z|[+-]\d\d(?::?\d\d)?)?",
                   re.IGNORECASE)
TIME_RANGE_ERROR = "підтримуються дати з 1900-01-01 до 2053-09-30 (межі ефемериди)"


def _parse_float(name: str, raw: str, lo: float, hi: float) -> float:
    raw = raw.strip()
    if not _NUMBER.fullmatch(raw):
        raise BadRequest(f"{name}: очікується число")
    v = float(raw.replace(",", "."))
    if not math.isfinite(v) or not lo <= v <= hi:
        raise BadRequest(f"{name}: має бути в межах {lo:g}…{hi:g}")
    return v


def parse_time(raw: str) -> datetime:
    """ISO 8601 з часовим поясом → UTC, з точністю до мілісекунди (як Date у JavaScript)."""
    m = _TIME.fullmatch(raw.strip())
    if not m:
        raise BadRequest("time: очікується ISO 8601, напр. 2024-11-01T22:30:01+02:00")
    if m[8] is None:
        raise BadRequest("time: вкажіть часовий пояс (+02:00 або Z)")
    tz = m[8].upper()
    sign = -1 if tz.startswith("-") else 1
    off = tz.lstrip("+-").replace(":", "")
    try:
        oh, om = (0, 0) if tz == "Z" else (int(off[:2]), int(off[2:] or 0))
        if oh > 23 or om > 59:
            raise ValueError
        offset = sign * timedelta(hours=oh, minutes=om)
        frac = int((m[7] or "0")[:3].ljust(3, "0")) * 1000
        t = datetime(int(m[1]), int(m[2]), int(m[3]), int(m[4]), int(m[5]), int(m[6] or 0), frac,
                     tzinfo=timezone(offset))
    except ValueError:
        raise BadRequest("time: такої дати чи часу не буває") from None
    try:
        t = t.astimezone(timezone.utc)
    except OverflowError:  # 0001-01-01 з додатним поясом — раніше за найменшу дату Python
        raise BadRequest(f"time: {TIME_RANGE_ERROR}") from None
    if not sky.in_ephemeris(t):
        raise BadRequest(f"time: {TIME_RANGE_ERROR}")
    return t


def _parse_params(fields: dict[str, str]) -> dict:
    p: dict = {}
    fields = {k: v.strip() for k, v in fields.items() if isinstance(v, str)}
    if fields.get("time"):
        p["time"] = parse_time(fields["time"]).isoformat()
    has_lat, has_lon = bool(fields.get("lat")), bool(fields.get("lon"))
    if has_lat != has_lon:
        raise BadRequest("lat і lon передаються разом")
    if has_lat:
        p["lat"] = _parse_float("lat", fields["lat"], -90, 90)
        p["lon"] = _parse_float("lon", fields["lon"], -180, 180)
    if fields.get("elevation_m"):
        p["elevation_m"] = _parse_float("elevation_m", fields["elevation_m"], -500, 9000)
    if fields.get("fov_deg"):
        p["fov_deg"] = _parse_float("fov_deg", fields["fov_deg"], 1, 180)
    has_flat, has_flon = bool(fields.get("fallback_lat")), bool(fields.get("fallback_lon"))
    if has_flat != has_flon:
        raise BadRequest("fallback_lat і fallback_lon передаються разом")
    if has_flat:
        p["fallback_lat"] = _parse_float("fallback_lat", fields["fallback_lat"], -90, 90)
        p["fallback_lon"] = _parse_float("fallback_lon", fields["fallback_lon"], -180, 180)
    if fields.get("fallback_elevation_m"):
        p["fallback_elevation_m"] = _parse_float("fallback_elevation_m", fields["fallback_elevation_m"], -500, 9000)
    return p


# ---------------------------------------------------------------- захист локального API

LOCAL_HOSTS = {"localhost", "127.0.0.1", "[::1]", "::1"}


def _host_name(host: str) -> str:
    """Ім'я з заголовка Host без порту: «127.0.0.1:8080» → «127.0.0.1», «[::1]:8080» → «[::1]»."""
    host = host.strip().lower()
    if host.startswith("["):
        return host[:host.find("]") + 1]
    return host.rsplit(":", 1)[0] if host.count(":") == 1 else host


def _allowed_hosts(cfg: Config) -> set[str] | None:
    """None — будь-які (ASTRO_ALLOWED_HOSTS=*)."""
    if "*" in cfg.allowed_hosts:
        return None
    hosts = LOCAL_HOSTS | set(cfg.allowed_hosts)
    if cfg.host not in ("0.0.0.0", "::", ""):
        hosts.add(_host_name(cfg.host))
    return hosts


@web.middleware
async def guard(request: web.Request, handler):
    """Захист сервера на localhost від сторонніх сайтів у браузері користувача.

    - Host не зі списку — відмова: так сайт не стане «тим самим походженням» через DNS rebinding
      і не прочитає фото з GPS-координатами.
    - Запити, що змінюють дані, — лише з цієї ж сторінки (Origin / Sec-Fetch-Site): інакше будь-який
      сайт міг би простим POST-запитом завантажувати файли чи міняти час і місце кадрів (CSRF).
    """
    allowed = request.app[ALLOWED]
    host = _host_name(request.host or "")
    if allowed is not None and host not in allowed:
        return _error(403, f"Невідоме ім'я хоста «{host}». Якщо сервер відкривають за цією адресою, "
                           "додайте її в ASTRO_ALLOWED_HOSTS.")
    if request.method not in ("GET", "HEAD", "OPTIONS"):
        site = request.headers.get("Sec-Fetch-Site")
        origin = request.headers.get("Origin")
        if site is not None and site not in ("same-origin", "none"):
            return _error(403, "Запит з іншого сайту відхилено")
        if origin is not None and origin != "null":
            from urllib.parse import urlsplit
            if urlsplit(origin).netloc.lower() != (request.host or "").lower():
                return _error(403, "Запит з іншого сайту відхилено")
        elif origin == "null":
            return _error(403, "Запит з іншого сайту відхилено")
    return await handler(request)


# Сторінка не ходить нікуди, крім цього сервера, і не має вбудованих скриптів чи атрибутів style
# (та сама політика, що й у статичної збірки, див. frontend/vite.config.js). На помилки сервера
# й файли вона теж ставиться: тоді чужий HTML чи SVG, відкритий як сторінка, нічого не виконає.
CSP = "; ".join([
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' blob: data:",
    "connect-src 'self'",
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
])
SECURITY_HEADERS = {
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
}


async def _security_headers(request: web.Request, response: web.StreamResponse) -> None:
    for k, v in SECURITY_HEADERS.items():
        response.headers.setdefault(k, v)


def _content_disposition(filename: str) -> str:
    """attachment з іменем у UTF-8 (RFC 6266) і ASCII-запасом без лапок і керівних символів."""
    from urllib.parse import quote

    ascii_name = "".join(c if 32 <= ord(c) < 127 and c not in '"\\' else "_" for c in filename) or "photo"
    return f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{quote(filename, safe="")}'


# ---------------------------------------------------------------- обробники


async def health(request: web.Request) -> web.Response:
    cfg = request.app[CFG]
    try:
        n_stars = len(catalog.load(cfg.catalog_dir))
    except FileNotFoundError:
        n_stars = 0
    return _json({
        "status": "ok" if n_stars else "no_catalog",
        "version": __version__,
        "solvers": {"tetra3rs": solve.tetra3_available(cfg.catalog_dir),
                    "astrometry.net": solve.astrometry_available()},
        "catalog_stars": n_stars,
        "ephemeris": "de421",
        "default_location": {"lat": cfg.default_lat, "lon": cfg.default_lon,
                             "elevation_m": cfg.default_elevation_m},
        "queue_length": request.app[JOBS].queue.qsize(),
    })


FIELD_MAX_BYTES = 1024


async def _read_field(part) -> str:
    """Текстове поле форми: читається не більше FIELD_MAX_BYTES (part.text() прочитав би все,
    а client_max_size на потоковий multipart не діє), значення обрізається до 200 символів."""
    data = bytearray()
    while chunk := await part.read_chunk(256):
        data += chunk
        if len(data) > FIELD_MAX_BYTES:
            raise BadRequest(f"Поле «{part.name}» задовге")
    return data.decode(part.get_charset(default="utf-8"), errors="replace")[:200]


async def create_job(request: web.Request) -> web.Response:
    cfg, jobs = request.app[CFG], request.app[JOBS]
    if not request.content_type.startswith("multipart/"):
        return _error(415, "Очікується multipart/form-data з полем file")
    limit = cfg.max_upload_mb * 1024 * 1024
    reader = await request.multipart()
    fields: dict[str, str] = {}
    job_id = job_dir = original = filename = None
    job = None
    try:
        async for part in reader:
            if part.name == "file" and part.filename:
                if job_id is not None:
                    raise BadRequest("Лише один файл на задачу")
                filename = Path(part.filename).name
                ext = Path(filename).suffix.lower()
                if ext not in ALLOWED_EXTENSIONS:
                    raise BadRequest(f"Непідтримуваний тип файлу: {ext or 'без розширення'}")
                job_id, job_dir = jobs.new_job_dir()
                original = f"original{ext}"
                size = 0
                with open(job_dir / original, "wb") as fh:
                    while chunk := await part.read_chunk(1 << 20):
                        size += len(chunk)
                        if size > limit:
                            raise BadRequest(f"Файл більший за {cfg.max_upload_mb} МБ")
                        fh.write(chunk)
                if size == 0:
                    raise BadRequest("Порожній файл")
            elif part.name:
                fields[part.name] = await _read_field(part)
        if job_id is None:
            raise BadRequest("Немає поля file")
        params = _parse_params(fields)
        job = jobs.submit(job_id, filename, original, params)
    except BadRequest as e:
        return _error(400, str(e))
    finally:
        # Задачу не створено (помилка в даних, обрив з'єднання, завеликий запит…): прибрати її теку
        if job is None and job_dir is not None:
            shutil.rmtree(job_dir, ignore_errors=True)
    return _json(_job_json(job), status=202)


async def list_jobs(request: web.Request) -> web.Response:
    jobs = sorted(request.app[JOBS].jobs.values(), key=lambda j: j.created, reverse=True)
    return _json([_job_json(j) for j in jobs])


async def get_job(request: web.Request) -> web.Response:
    jobs = request.app[JOBS]
    job = jobs.get(request.match_info["id"])
    if job is None:
        return _error(404, "Задачу не знайдено")
    # result.json буває в кілька МБ: читання й розбір — не в циклі подій, щоб не гальмувати інші запити
    result = await _off_loop(jobs.result, job.id) if job.status == DONE else None
    return _json(_job_json(job, result))


async def get_preview(request: web.Request) -> web.StreamResponse:
    jobs = request.app[JOBS]
    job = jobs.get(request.match_info["id"])
    f = jobs.job_dir(request.match_info["id"]) / "preview.jpg"
    if job is None or not f.is_file():
        return _error(404, "Прев'ю ще немає")
    # no-cache: браузер перепитує (з ETag це 304), тож прев'ю, запитане посеред обробки, не застрягає в кеші
    return web.FileResponse(f, headers={"Cache-Control": "private, no-cache"})


async def get_thumb(request: web.Request) -> web.StreamResponse:
    jobs = request.app[JOBS]
    job = jobs.get(request.match_info["id"])
    d = jobs.job_dir(request.match_info["id"])
    # Кадри, оброблені до появи мініатюр, мають лише прев'ю
    f = next((p for p in (d / "thumb.jpg", d / "preview.jpg") if p.is_file()), None)
    if job is None or f is None:
        return _error(404, "Мініатюри ще немає")
    return web.FileResponse(f, headers={"Cache-Control": "private, no-cache"})


async def get_original(request: web.Request) -> web.StreamResponse:
    jobs = request.app[JOBS]
    job = jobs.get(request.match_info["id"])
    if job is None:
        return _error(404, "Задачу не знайдено")
    return web.FileResponse(jobs.job_dir(job.id) / job.original, headers={
        "Content-Disposition": _content_disposition(job.filename)})


async def delete_job(request: web.Request) -> web.Response:
    jobs = request.app[JOBS]
    job_id = request.match_info["id"]
    if jobs.get(job_id) is None:
        return _error(404, "Задачу не знайдено")
    if not jobs.delete(job_id):
        return _error(409, "Задача зараз обробляється")
    return web.Response(status=204)


async def set_observation(request: web.Request) -> web.Response:
    """Новий час і/або місце: висоти, планети, Місяць і горизонт перераховуються за секунду."""
    cfg, jobs = request.app[CFG], request.app[JOBS]
    job_id = request.match_info["id"]
    job = jobs.get(job_id)
    if job is None:
        return _error(404, "Задачу не знайдено")
    if job.status != DONE:
        return _error(409, "Кадр ще не оброблено")
    if request.content_type != "application/json":
        # Лише JSON: text/plain сторонній сайт міг би надіслати без попереднього CORS-запиту
        return _error(415, "Очікується Content-Type: application/json")
    try:
        body = await request.json()
        if not isinstance(body, dict):
            raise ValueError
    except ValueError:
        return _error(400, "Очікується JSON-об'єкт: time, lat, lon, elevation_m")
    allowed = {"time", "lat", "lon", "elevation_m"}
    fields = {k: str(v) for k, v in body.items() if k in allowed and v not in (None, "")}
    try:
        params = _parse_params(fields)
    except BadRequest as e:
        return _error(400, str(e))
    if not params:
        return _error(400, "Вкажіть час (time) або місце (lat і lon)")
    result = await _off_loop(jobs.result, job_id)
    if result is None or not result.get("solved"):
        return _error(409, "Кадр не розв'язано: висоти й планети рахувати нема від чого")
    when = datetime.fromisoformat(params["time"]) if "time" in params else None
    result = await asyncio.get_running_loop().run_in_executor(None, functools.partial(
        pipeline.reobserve, result, cfg, when, params.get("lat"), params.get("lon"), params.get("elevation_m")))
    job = await _off_loop(jobs.save_result, job_id, result, params)
    if job is None:
        return _error(404, "Задачу не знайдено")
    return _json(_job_json(job, result))


async def index(request: web.Request) -> web.StreamResponse:
    page = request.app[CFG].web_dir / "index.html"
    if page.is_file():
        # Сторінка посилається на ресурси з хешем в імені, тож її саму не кешуємо
        return web.FileResponse(page, headers={"Cache-Control": "no-cache"})
    return web.Response(text=(
        "SkyLabel працює, але вебсторінку не зібрано (немає index.html у ASTRO_WEB_DIR).\n"
        "Зберіть її: cd frontend && npm ci && npm run build. API доступне за адресою /api/.\n"),
        content_type="text/plain", charset="utf-8")


# ---------------------------------------------------------------- застосунок


def create_app(cfg: Config) -> web.Application:
    app = web.Application(client_max_size=(cfg.max_upload_mb + 1) * 1024 * 1024, middlewares=[guard])
    app[CFG] = cfg
    app[ALLOWED] = _allowed_hosts(cfg)
    app[JOBS] = JobManager(cfg)

    async def on_startup(app: web.Application) -> None:
        await app[JOBS].start()
        log.info("Готово: каталог %s, дані %s", cfg.catalog_dir, cfg.data_dir)

    async def on_cleanup(app: web.Application) -> None:
        await app[JOBS].stop()

    app.on_response_prepare.append(_security_headers)
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    app.router.add_get("/", index)
    app.router.add_get("/api/health", health)
    app.router.add_post("/api/jobs", create_job)
    app.router.add_get("/api/jobs", list_jobs)
    app.router.add_get(f"/api/jobs/{JOB_ID}", get_job)
    app.router.add_delete(f"/api/jobs/{JOB_ID}", delete_job)
    app.router.add_get(f"/api/jobs/{JOB_ID}/preview", get_preview)
    app.router.add_get(f"/api/jobs/{JOB_ID}/thumb", get_thumb)
    app.router.add_get(f"/api/jobs/{JOB_ID}/original", get_original)
    app.router.add_post(f"/api/jobs/{JOB_ID}/observation", set_observation)
    # Тека може з'явитися вже після старту (збірка фронтенду), тож додаємо маршрут завжди
    cfg.web_dir.mkdir(parents=True, exist_ok=True)
    app.router.add_static("/static/", cfg.web_dir)
    return app
