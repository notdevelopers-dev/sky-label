#!/bin/sh
# Збирає tetra3.wasm для статичної версії сторінки. Потрібні Rust і ціль wasm32-wasip1:
#   rustup target add wasm32-wasip1
set -e
cd "$(dirname "$0")"
cargo build --release --target wasm32-wasip1
mkdir -p ../../frontend/static-public/wasm
cp target/wasm32-wasip1/release/tetra3_web.wasm ../../frontend/static-public/wasm/tetra3.wasm
ls -l ../../frontend/static-public/wasm/tetra3.wasm
