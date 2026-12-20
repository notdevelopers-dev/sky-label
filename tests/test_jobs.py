"""Черга сервера: відновлення після перезапуску і стійкість циклу обробки."""

import asyncio
import json
from dataclasses import asdict, replace

from sky_label import jobs as jobs_mod
from sky_label.jobs import CRASHED, DONE, FAILED, QUEUED, RUNNING, Job, JobManager
from test_observation import CFG


def manager(tmp_path):
    return JobManager(replace(CFG, data_dir=tmp_path))


def put(m, job):
    d = m.job_dir(job.id)
    d.mkdir(parents=True)
    (d / "job.json").write_text(json.dumps(asdict(job)), encoding="utf-8")


def test_restart_requeues_by_upload_time_and_fails_a_frame_that_crashed_twice(tmp_path):
    m = manager(tmp_path)
    put(m, Job(id="b" * 32, filename="b.jpg", original="o.jpg", status=QUEUED, created="2025-01-02T00:00:00+00:00"))
    put(m, Job(id="a" * 32, filename="a.jpg", original="o.jpg", status=RUNNING, attempts=1,
               created="2025-01-03T00:00:00+00:00"))
    put(m, Job(id="c" * 32, filename="c.jpg", original="o.jpg", status=RUNNING, attempts=2,
               created="2025-01-01T00:00:00+00:00"))
    put(m, Job(id="d" * 32, filename="d.jpg", original="o.jpg", status=DONE))
    (tmp_path / "jobs" / ("e" * 32)).mkdir()      # обірване завантаження: теки без job.json
    m._load_existing()
    order = []
    while not m.queue.empty():
        order.append(m.queue.get_nowait())
    assert order == ["b" * 32, "a" * 32]          # за часом завантаження, а не за id
    assert m.jobs["a" * 32].status == QUEUED
    assert (m.jobs["c" * 32].status, m.jobs["c" * 32].error) == (FAILED, CRASHED)
    assert m.jobs["d" * 32].status == DONE
    assert not (tmp_path / "jobs" / ("e" * 32)).exists()


def test_queue_survives_an_error_outside_the_job(tmp_path, monkeypatch):
    m = manager(tmp_path)
    seen = []

    async def flaky(job_id):
        seen.append(job_id)
        if len(seen) == 1:
            raise OSError("диск заповнено")

    monkeypatch.setattr(m, "_process", flaky)
    real_sleep = asyncio.sleep
    monkeypatch.setattr(jobs_mod.asyncio, "sleep", lambda s: real_sleep(0))

    async def run():
        task = asyncio.create_task(m._run())
        m.queue.put_nowait("1")
        m.queue.put_nowait("2")
        for _ in range(50):
            await asyncio.sleep(0)
            if len(seen) == 2:
                break
        task.cancel()
        return task

    asyncio.run(run())
    assert seen == ["1", "2"]


def test_timeout_fails_the_job_and_restarts_the_worker(tmp_path, monkeypatch):
    m = manager(tmp_path)
    m.cfg = replace(m.cfg, job_timeout_s=0.05)
    m.job_dir("f" * 32).mkdir(parents=True)
    job = m.submit("f" * 32, "f.jpg", "o.jpg", {})
    restarted = []

    class SlowPool:
        def submit(self, *a, **k):
            raise AssertionError

    async def make_pool():
        restarted.append(True)
        m.pool = SlowPool()

    monkeypatch.setattr(m, "_make_pool", make_pool)

    async def run():
        m.pool = SlowPool()
        loop = asyncio.get_running_loop()
        monkeypatch.setattr(loop, "run_in_executor", lambda *a: loop.create_future())  # ніколи не завершиться
        await m._process(job.id)

    asyncio.run(run())
    assert m.jobs[job.id].status == FAILED
    assert "довше" in m.jobs[job.id].error
    assert m.jobs[job.id].attempts == 1
    assert restarted


def test_save_result_after_delete_returns_none_and_leaves_no_folder(tmp_path):
    """DELETE посеред перерахунку часу й місця: 404, а не 500, і тека не з'являється знову."""
    m = manager(tmp_path)
    job = Job(id="f" * 32, filename="f.jpg", original="o.jpg", status=DONE)
    put(m, job)
    m._load_existing()
    assert m.save_result(job.id, {"solved": True}, {"lat": 1.0}).params == {"lat": 1.0}
    assert m.delete(job.id)
    assert m.save_result(job.id, {"solved": True}, {"lat": 2.0}) is None
    assert not m.job_dir(job.id).exists()
