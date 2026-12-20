#!/usr/bin/env python3
"""Ліцензії Rust-коду, що потрапляє в tetra3.wasm → frontend/src/engine/tetra3.licenses.txt.

Обходить граф залежностей `cargo metadata` для wasm32-wasip1 лише звичайними (normal)
ребрами: build-скрипти, dev-залежності й процедурні макроси (serde_derive, syn…) у .wasm
не потрапляють, тож і в список теж. До кожного крейта береться текст його ліцензії з самого
пакета (LICENSE*, COPYING*). Додаються стандартна бібліотека Rust і wasi-libc, які
компілятор вбудовує в модуль. Вивід детермінований (без шляхів і дат): CI перезапускає
build.sh і перевіряє, що закомічений файл не змінився.

    python3 licenses.py [--out ../../frontend/src/engine/tetra3.licenses.txt]
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
TARGET = "wasm32-wasip1"
LICENSE_NAMES = ("license", "licence", "copying", "notice")

# Код, який rustc вбудовує в модуль поза крейтами з Cargo.lock
TOOLCHAIN = """\
== Стандартна бібліотека Rust (core, alloc, std) ==
Ліцензія: MIT OR Apache-2.0 (обрано MIT) — https://github.com/rust-lang/rust
Copyright (c) The Rust Project Contributors

== wasi-libc (частина цілі wasm32-wasip1: malloc і системні виклики WASI) ==
Ліцензія: Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT (обрано MIT) — https://github.com/WebAssembly/wasi-libc
malloc — dlmalloc (Doug Lea), суспільне надбання (CC0).
Copyright (c) wasi-libc contributors

Обидва — на умовах ліцензії MIT:

Permission is hereby granted, free of charge, to any person obtaining a copy of this
software and associated documentation files (the "Software"), to deal in the Software
without restriction, including without limitation the rights to use, copy, modify, merge,
publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons
to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or
substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR
PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE
FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.
"""


def metadata() -> dict:
    out = subprocess.run(
        ["cargo", "metadata", "--format-version", "1", "--filter-platform", TARGET, "--locked"],
        cwd=HERE, check=True, capture_output=True, text=True,
    ).stdout
    return json.loads(out)


def shipped(meta: dict) -> list[dict]:
    """Пакети, чий код потрапляє в .wasm: від кореня лише normal-залежностями, без proc-macro."""
    pkgs = {p["id"]: p for p in meta["packages"]}
    nodes = {n["id"]: n for n in meta["resolve"]["nodes"]}
    root = meta["resolve"]["root"]
    seen: set[str] = set()
    stack = [root]
    while stack:
        pid = stack.pop()
        if pid in seen:
            continue
        seen.add(pid)
        for dep in nodes[pid]["deps"]:
            if not any(k["kind"] is None for k in dep["dep_kinds"]):
                continue
            if any("proc-macro" in t["kind"] for t in pkgs[dep["pkg"]]["targets"]):
                continue
            stack.append(dep["pkg"])
    seen.discard(root)
    return sorted((pkgs[i] for i in seen), key=lambda p: (p["name"], p["version"]))


def license_texts(pkg: dict) -> list[tuple[str, str]]:
    """Тексти ліцензій з пакета. Для «… OR MIT» досить MIT (її й обираємо), для AND — усі."""
    root = Path(pkg["manifest_path"]).parent
    files = sorted(f for f in root.iterdir()
                   if f.is_file() and f.name.lower().startswith(LICENSE_NAMES))
    expr = pkg.get("license") or ""
    if " OR " in expr and " AND " not in expr and "MIT" in expr.split(" OR "):
        mit = [f for f in files if "mit" in f.name.lower()]
        files = mit or files
    return [(f.name, f.read_text(encoding="utf-8", errors="replace").strip()) for f in files]


def render(pkgs: list[dict]) -> str:
    parts = [
        "Ліцензії коду Rust у tetra3.wasm (генерує wasm/tetra3-web/licenses.py — не правити вручну).",
        "",
        TOOLCHAIN,
    ]
    for p in pkgs:
        authors = ", ".join(p.get("authors") or []) or "—"
        link = p.get("repository") or p.get("homepage") or f"https://crates.io/crates/{p['name']}"
        chosen = " (обрано MIT)" if " OR " in (p.get("license") or "") else ""
        parts += [f"== {p['name']} {p['version']} ==",
                  f"Ліцензія: {p.get('license') or '—'}{chosen} — {link}",
                  f"Автори: {authors}", ""]
        texts = license_texts(p)
        if not texts:
            sys.exit(f"{p['name']} {p['version']}: у пакеті немає файлу ліцензії — додайте текст вручну")
        for name, text in texts:
            parts += [f"--- {name} ---", text, ""]
    return "\n".join(parts).rstrip() + "\n"


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", type=Path, default=HERE / "../../frontend/src/engine/tetra3.licenses.txt")
    args = ap.parse_args()
    pkgs = shipped(metadata())
    args.out.write_text(render(pkgs), encoding="utf-8")
    print(f"{args.out.name}: {len(pkgs)} крейтів: " + ", ".join(p["name"] for p in pkgs))


if __name__ == "__main__":
    main()
