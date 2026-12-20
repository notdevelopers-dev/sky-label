"""Захист локального API: Host (DNS rebinding), Origin/Sec-Fetch-Site (CSRF), ім'я файлу в заголовку."""

import asyncio
from dataclasses import replace

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from sky_label.server import ALLOWED, SECURITY_HEADERS, _allowed_hosts, _content_disposition, _security_headers, guard
from test_observation import CFG


async def _ok(request):
    return web.Response(text="ok")


def call(method, headers, allowed_hosts=()):
    async def run():
        app = web.Application(middlewares=[guard])
        app[ALLOWED] = _allowed_hosts(replace(CFG, host="127.0.0.1", allowed_hosts=allowed_hosts))
        app.router.add_route("*", "/x", _ok)
        async with TestClient(TestServer(app)) as client:
            r = await client.request(method, "/x", headers=headers)
            return r.status
    return asyncio.run(run())


@pytest.mark.parametrize("host, allowed, status", [
    ("127.0.0.1:8080", (), 200),
    ("localhost:8080", (), 200),
    ("[::1]:8080", (), 200),
    ("evil.example:8080", (), 403),             # DNS rebinding: ім'я чужого сайту, адреса — 127.0.0.1
    ("sky.local", ("sky.local",), 200),
    ("anything.example", ("*",), 200),
])
def test_host_is_checked(host, allowed, status):
    assert call("GET", {"Host": host}, allowed) == status


@pytest.mark.parametrize("headers, status", [
    ({"Origin": "http://127.0.0.1:8080", "Sec-Fetch-Site": "same-origin"}, 200),
    ({}, 200),                                   # curl, скрипти: без Origin
    ({"Origin": "https://evil.example"}, 403),
    ({"Sec-Fetch-Site": "cross-site"}, 403),
    ({"Origin": "null"}, 403),                   # пісочниця чи file://
])
def test_writes_only_from_the_same_page(headers, status):
    assert call("POST", {"Host": "127.0.0.1:8080", **headers}) == status


def test_reads_from_other_sites_are_not_blocked_by_origin():
    # Читання відповіді чужим сайтом і так блокує браузер (немає CORS); головне — Host
    assert call("GET", {"Host": "127.0.0.1:8080", "Sec-Fetch-Site": "cross-site"}) == 200


def test_content_disposition_keeps_unicode_and_cannot_break_the_header():
    v = _content_disposition('зоря "a".jpg')
    assert v.startswith('attachment; filename="')
    assert v.count('"') == 2
    assert "filename*=UTF-8''%D0%B7%D0%BE%D1%80%D1%8F%20%22a%22.jpg" in v


def test_security_headers_on_pages_and_errors():
    async def run():
        app = web.Application(middlewares=[guard])
        app[ALLOWED] = _allowed_hosts(replace(CFG, host="127.0.0.1"))
        app.on_response_prepare.append(_security_headers)
        app.router.add_route("*", "/x", _ok)
        async with TestClient(TestServer(app)) as client:
            ok = await client.get("/x")
            denied = await client.get("/x", headers={"Host": "evil.example"})
            return ok.status, ok.headers, denied.status, denied.headers
    s1, h1, s2, h2 = asyncio.run(run())
    assert (s1, s2) == (200, 403)
    for h in (h1, h2):
        for k, v in SECURITY_HEADERS.items():
            assert h[k] == v
    assert "script-src 'self'" in h1["Content-Security-Policy"]


def test_form_fields_are_read_with_a_limit():
    """Текстове поле форми читається не довше FIELD_MAX_BYTES: інакше сервер приймав би будь-який обсяг."""
    from aiohttp import FormData

    from sky_label.server import FIELD_MAX_BYTES, BadRequest, _read_field

    async def handler(request):
        out = {}
        try:
            async for part in await request.multipart():
                out[part.name] = await _read_field(part)
        except BadRequest as e:
            return web.json_response({"error": str(e)}, status=400)
        return web.json_response(out)

    async def run(value):
        app = web.Application()
        app.router.add_post("/x", handler)
        async with TestClient(TestServer(app)) as client:
            fd = FormData(default_to_multipart=True)
            fd.add_field("lat", value)
            r = await client.post("/x", data=fd)
            return r.status, await r.json()

    assert asyncio.run(run("50,45")) == (200, {"lat": "50,45"})
    assert asyncio.run(run("x" * 500)) == (200, {"lat": "x" * 200})       # як раніше: обрізається до 200
    assert asyncio.run(run("x" * (FIELD_MAX_BYTES + 1))) == (400, {"error": "Поле «lat» задовге"})
