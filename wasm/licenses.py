#!/usr/bin/env python3
"""Ліцензії Rust-коду, що потрапляє в модуль WebAssembly (tetra3.wasm, jxl.wasm) → *.licenses.txt.

Запускається з теки крейта (його build.sh); ціль береться з rust-toolchain.toml крейта.
Обходить граф залежностей `cargo metadata` для цієї цілі лише звичайними (normal)
ребрами: build-скрипти, dev-залежності й процедурні макроси (serde_derive, syn…) у .wasm
не потрапляють, тож і в список теж. До кожного крейта береться текст його ліцензії з самого
пакета (LICENSE*, COPYING*), а якщо там його немає — з wasm/licenses/<крейт>.txt. Додаються
стандартна бібліотека Rust і її розподільник пам'яті (wasi-libc чи dlmalloc), які компілятор
вбудовує в модуль. Вивід детермінований (без шляхів і дат): CI перезапускає build.sh і
перевіряє, що закомічений файл не змінився.

    cd wasm/tetra3-web && python3 ../licenses.py --out ../../frontend/src/engine/tetra3.licenses.txt
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

import tomllib

HERE = Path(__file__).resolve().parent
LICENSE_NAMES = ("license", "licence", "copying", "notice")

# Код, який rustc вбудовує в модуль поза крейтами з Cargo.lock: std і розподільник пам'яті цілі
STD = """\
== Стандартна бібліотека Rust (core, alloc, std) ==
Ліцензія: MIT OR Apache-2.0 (обрано MIT) — https://github.com/rust-lang/rust
Copyright (c) The Rust Project Contributors
"""
ALLOCATOR = {
    "wasm32-wasip1": """\
== wasi-libc (частина цілі wasm32-wasip1: malloc і системні виклики WASI) ==
Ліцензія: Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT (обрано MIT) — https://github.com/WebAssembly/wasi-libc
malloc — dlmalloc (Doug Lea), суспільне надбання (CC0).
Copyright (c) wasi-libc contributors
""",
    "wasm32-unknown-unknown": """\
== dlmalloc (розподільник пам'яті std для цілі wasm32-unknown-unknown) ==
Ліцензія: MIT OR Apache-2.0 (обрано MIT) — https://github.com/alexcrichton/dlmalloc-rs
Порт на Rust розподільника dlmalloc Дуга Лі (Doug Lea; суспільне надбання, CC0).
Copyright (c) 2014 Alex Crichton
""",
}
MIT = """\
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


def target(crate: Path) -> str:
    """Ціль збірки — перша з rust-toolchain.toml крейта (build.sh збирає саме під неї)."""
    return tomllib.loads((crate / "rust-toolchain.toml").read_text())["toolchain"]["targets"][0]


def metadata(crate: Path, tgt: str) -> dict:
    out = subprocess.run(
        ["cargo", "metadata", "--format-version", "1", "--filter-platform", tgt, "--locked"],
        cwd=crate, check=True, capture_output=True, text=True,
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
    texts = [(f.name, f.read_text(encoding="utf-8", errors="replace").strip()) for f in files]
    fallback = HERE / "licenses" / f"{pkg['name']}.txt"
    if not texts and fallback.exists():
        # Перший рядок файлу — пояснення (#), звідки текст; у licenses.txt він не потрапляє
        lines = fallback.read_text(encoding="utf-8").splitlines()
        texts = [(f"wasm/licenses/{fallback.name}", "\n".join(l for l in lines if not l.startswith("# ")).strip())]
    return texts


def render(pkgs: list[dict], module: str, tgt: str) -> str:
    parts = [
        f"Ліцензії коду Rust у {module} (генерує wasm/licenses.py — не правити вручну).",
        "",
        STD,
        ALLOCATOR[tgt],
        MIT,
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
            sys.exit(f"{p['name']} {p['version']}: у пакеті немає файлу ліцензії — додайте його текст у wasm/licenses/{p['name']}.txt")
        for name, text in texts:
            parts += [f"--- {name} ---", text, ""]
    return "\n".join(parts).rstrip() + "\n"


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", type=Path, required=True, help="<модуль>.licenses.txt поруч із <модуль>.wasm")
    args = ap.parse_args()
    crate = Path.cwd()
    tgt = target(crate)
    module = args.out.name.removesuffix(".licenses.txt") + ".wasm"
    pkgs = shipped(metadata(crate, tgt))
    args.out.write_text(render(pkgs, module, tgt), encoding="utf-8")
    print(f"{args.out.name}: {len(pkgs)} крейтів: " + ", ".join(p["name"] for p in pkgs))


if __name__ == "__main__":
    main()
