#!/bin/sh
# Збирає tetra3.wasm для статичної версії сторінки. Потрібні Rust і ціль wasm32-wasip1:
#   rustup target add wasm32-wasip1
set -e
cd "$(dirname "$0")"
# Шляхи до залежностей і до проєкту потрапляють у тексти panic у .wasm; без заміни файл
# залежить від того, де лежать ~/.cargo і репозиторій (CI перевіряє, що збірка збігається з закоміченою).
CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
export RUSTFLAGS="${RUSTFLAGS:+$RUSTFLAGS }--remap-path-prefix=$CARGO_HOME=/cargo --remap-path-prefix=$(pwd)=/src"
cargo build --release --target wasm32-wasip1
cp target/wasm32-wasip1/release/tetra3_web.wasm ../../frontend/src/engine/tetra3.wasm
ls -l ../../frontend/src/engine/tetra3.wasm
