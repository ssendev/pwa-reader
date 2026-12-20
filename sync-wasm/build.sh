#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
RUSTFLAGS='--cfg getrandom_backend="wasm_js"' cargo build --target wasm32-unknown-unknown --release
wasm-bindgen \
  --target web \
  --no-typescript \
  --out-dir pkg \
  target/wasm32-unknown-unknown/release/ebookreader_sync_wasm.wasm

if command -v wasm-opt >/dev/null 2>&1; then
  wasm-opt -Oz -o pkg/ebookreader_sync_wasm_bg.wasm pkg/ebookreader_sync_wasm_bg.wasm
fi

ls -lh pkg/
