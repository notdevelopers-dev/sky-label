#!/bin/sh
# Збирає jxl.wasm (декодер JPEG XL для лінійних DNG) для статичної версії сторінки.
# Потрібен rustup: закріплений toolchain і ціль wasm32-unknown-unknown ставляться самі.
set -e
cd "$(dirname "$0")"
# Шляхи до залежностей і до проєкту потрапляють у тексти panic у .wasm; без заміни файл
# залежить від того, де лежать ~/.cargo і репозиторій (CI перевіряє, що збірка збігається з закоміченою).
CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
# simd128 є в усіх браузерах із support.ts (Chrome 91+, Safari 16.4+, Firefox 89+) і вдвічі прискорює декодування
export RUSTFLAGS="${RUSTFLAGS:+$RUSTFLAGS }-C target-feature=+simd128 --remap-path-prefix=$CARGO_HOME=/cargo --remap-path-prefix=$(pwd)=/src"
cargo build --release --locked --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/jxl_web.wasm ../../frontend/src/engine/jxl.wasm
ls -l ../../frontend/src/engine/jxl.wasm
# Ліцензії Rust-коду, що потрапив у модуль (входять у licenses.txt статичної збірки)
python3 ../licenses.py --out ../../frontend/src/engine/jxl.licenses.txt
