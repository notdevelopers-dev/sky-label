"""Черга задач: одна задача обробляється за раз в окремому процесі.

Кожна задача живе в теці data/jobs/<id>/:
    job.json       — статус і параметри
    original.<ext> — завантажений файл
    preview.jpg    — прев'ю тієї самої орієнтації й розміру
    thumb.jpg      — мініатюра для списку
    result.json    — результат (коли готово)
"""

from __future__ import annotations

import asyncio
import json
import logging
import multiprocessing
import os
import shutil
import traceback
import uuid
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path

from .config import Config

log = logging.getLogger(__name__)

QUEUED, RUNNING, DONE, FAILED = "queued", "running", "done", "failed"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


@dataclass
class Job:
    id: str
    filename: str
    original: str
    status: str = QUEUED
    created: str = field(default_factory=_now)
    started: str | None = None
    finished: str | None = None
    error: str | None = None
    params: dict = field(default_factory=dict)
    # Скільки разів задачу брали в обробку (див. MAX_ATTEMPTS)
    attempts: int = 0


# Задача, посеред якої сервер двічі зупинився (напр. контейнер убито через пам'ять), більше не береться:
# інакше після кожного перезапуску сервер падав би на тому самому кадрі знову.
MAX_ATTEMPTS = 2
CRASHED = ("Обробку цього кадру двічі обірвано разом із сервером — ймовірно, забракло пам'яті. "
           "Спробуйте менший кадр або дайте контейнеру більше пам'яті.")


# ---------------------------------------------------- робочий процес

_worker_cfg: Config | None = None


def _worker_init(cfg: Config) -> None:
    global _worker_cfg
    _worker_cfg = cfg


def _worker_warmup() -> None:
    from .pipeline import warmup

    warmup(_worker_cfg)


def _worker_run(job_dir: str, original: str, params: dict) -> None:
    import warnings

    from .pipeline import Overrides, process

    warnings.filterwarnings("ignore", module="astropy")
    ov = Overrides(
        time_utc=datetime.fromisoformat(params["time"]) if params.get("time") else None,
        lat=params.get("lat"), lon=params.get("lon"),
        elevation_m=params.get("elevation_m"), fov_deg=params.get("fov_deg"),
        fallback_lat=params.get("fallback_lat"), fallback_lon=params.get("fallback_lon"),
        fallback_elevation_m=params.get("fallback_elevation_m"),
    )
    d = Path(job_dir)
    result = process(d / original, d / "preview.jpg", _worker_cfg, ov, thumb_path=d / "thumb.jpg")
    tmp = d / "result.json.tmp"
    tmp.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, d / "result.json")


# ---------------------------------------------------- менеджер


class JobManager:
    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.root = cfg.data_dir / "jobs"
        self.root.mkdir(parents=True, exist_ok=True)
        self.jobs: dict[str, Job] = {}
        self.queue: asyncio.Queue[str] = asyncio.Queue()
        self.pool: ProcessPoolExecutor | None = None
        self._task: asyncio.Task | None = None

    # -- зберігання
    def job_dir(self, job_id: str) -> Path:
        return self.root / job_id

    def _save(self, job: Job) -> None:
        p = self.job_dir(job.id) / "job.json"
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps(asdict(job), ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, p)

    def _load_existing(self) -> None:
        loaded = []
        for d in self.root.iterdir():
            f = d / "job.json"
            if not f.is_file():
                # Тека без job.json — завантаження, що обірвалося до створення задачі
                if d.is_dir():
                    log.warning("Тека %s без job.json, видаляю", d.name)
                    shutil.rmtree(d, ignore_errors=True)
                continue
            try:
                loaded.append(Job(**json.loads(f.read_text(encoding="utf-8"))))
            except Exception:
                log.warning("Пошкоджений %s, пропускаю", f)
        for job in sorted(loaded, key=lambda j: j.created):  # черга — у порядку завантаження
            if job.status == RUNNING and job.attempts >= MAX_ATTEMPTS:
                job.status, job.error, job.finished = FAILED, CRASHED, _now()
                self._save(job)
            elif job.status in (QUEUED, RUNNING):
                # Сервер зупинили посеред обробки: поставити в чергу знову
                job.status, job.started = QUEUED, None
                self._save(job)
                self.queue.put_nowait(job.id)
            self.jobs[job.id] = job

    # -- життєвий цикл
    def _kill_pool(self) -> None:
        """Зупинити робочий процес, навіть якщо він посеред обробки (shutdown сам його не перериває)."""
        if not self.pool:
            return
        for p in list(getattr(self.pool, "_processes", {}).values()):
            p.kill()
        self.pool.shutdown(wait=False, cancel_futures=True)
        self.pool = None

    async def _make_pool(self) -> None:
        self._kill_pool()
        ctx = multiprocessing.get_context("spawn")
        self.pool = ProcessPoolExecutor(max_workers=1, mp_context=ctx,
                                        initializer=_worker_init, initargs=(self.cfg,))
        await asyncio.get_running_loop().run_in_executor(self.pool, _worker_warmup)

    async def start(self) -> None:
        await self._make_pool()
        self._load_existing()
        self._task = asyncio.create_task(self._run())
        self._task.add_done_callback(self._queue_stopped)

    @staticmethod
    def _queue_stopped(task: asyncio.Task) -> None:
        if not task.cancelled() and task.exception() is not None:
            log.critical("Черга задач зупинилася: %r", task.exception(), exc_info=task.exception())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
        self._kill_pool()

    # -- операції
    def new_job_dir(self) -> tuple[str, Path]:
        job_id = uuid.uuid4().hex
        d = self.job_dir(job_id)
        d.mkdir(parents=True)
        return job_id, d

    def submit(self, job_id: str, filename: str, original: str, params: dict) -> Job:
        job = Job(id=job_id, filename=filename, original=original, params=params)
        self._save(job)
        self.jobs[job_id] = job
        self.queue.put_nowait(job_id)
        return job

    def get(self, job_id: str) -> Job | None:
        return self.jobs.get(job_id)

    def result(self, job_id: str) -> dict | None:
        f = self.job_dir(job_id) / "result.json"
        return json.loads(f.read_text(encoding="utf-8")) if f.is_file() else None

    def save_result(self, job_id: str, result: dict, params: dict) -> Job | None:
        """Записати оновлений результат (напр. новий час чи місце) і параметри задачі.
        None — задачу тим часом видалили (перерахунок триває секунду, DELETE міг прийти посередині)."""
        if job_id not in self.jobs:
            return None
        d = self.job_dir(job_id)
        try:
            tmp = d / "result.json.tmp"
            tmp.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, d / "result.json")
            job = self.jobs.get(job_id)
            if job is None:
                return None
            job.params.update(params)
            self._save(job)
        except FileNotFoundError:          # теку видалено посеред запису
            return None
        if job_id not in self.jobs:         # видалено після запису: не лишати теку без задачі
            shutil.rmtree(d, ignore_errors=True)
            return None
        return job

    def delete(self, job_id: str) -> bool:
        job = self.jobs.get(job_id)
        if job is None or job.status == RUNNING:
            return False
        del self.jobs[job_id]          # якщо ще в черзі, воркер її пропустить
        shutil.rmtree(self.job_dir(job_id), ignore_errors=True)
        return True

    async def _run(self) -> None:
        while True:
            job_id = await self.queue.get()
            try:
                await self._process(job_id)
            except asyncio.CancelledError:
                raise
            except Exception:
                # Збій поза самою обробкою (диск заповнено, пул не перезапустився…): черга має жити далі
                log.exception("Черга: збій на задачі %s", job_id)
                await asyncio.sleep(5)

    async def _process(self, job_id: str) -> None:
        job = self.jobs.get(job_id)
        if job is None or job.status != QUEUED:
            return
        job.status, job.started, job.attempts = RUNNING, _now(), job.attempts + 1
        self._save(job)
        try:
            if self.pool is None:
                await self._make_pool()
            fut = asyncio.get_running_loop().run_in_executor(
                self.pool, _worker_run, str(self.job_dir(job_id)), job.original, job.params)
            await asyncio.wait_for(fut, timeout=self.cfg.job_timeout_s)
            job.status, job.error = DONE, None
        except asyncio.TimeoutError:
            log.error("Задача %s: довше %g с, зупиняю робочий процес", job_id, self.cfg.job_timeout_s)
            job.status, job.error = FAILED, f"Обробка тривала довше {self.cfg.job_timeout_s:g} с і була зупинена"
            await self._restart_pool()
        except BrokenProcessPool:
            # Робочий процес аварійно завершився (напр. збій у нативній бібліотеці чи нестача пам'яті)
            log.error("Задача %s: робочий процес упав, перезапускаю", job_id)
            job.status, job.error = FAILED, "Робочий процес аварійно завершився (можливо, забракло пам'яті)"
            await self._restart_pool()
        except Exception as e:
            log.error("Задача %s: %s", job_id, traceback.format_exc())
            job.status, job.error = FAILED, f"{type(e).__name__}: {e}"
        job.finished = _now()
        if job_id in self.jobs:
            self._save(job)

    async def _restart_pool(self) -> None:
        try:
            await self._make_pool()
        except Exception:
            # Наступна задача спробує ще раз (_process створює пул, якщо його немає)
            log.exception("Не вдалося перезапустити робочий процес")
            self._kill_pool()
