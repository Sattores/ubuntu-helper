#!/usr/bin/env bash
# Запуск Ubuntu Helper (отладочная сборка).
# Ключ Claude берётся из ~/MyDev/.env (CLSTRM_ANTHROPIC_API_KEY).
cd "$(dirname "$0")"
# NVIDIA + WebKitGTK: без этого вебвью рисуется пустым (DMA-BUF/GBM не заводится).
export WEBKIT_DISABLE_DMABUF_RENDERER=1
BIN="src-tauri/target/debug/ubuntu-helper"
if [ ! -x "$BIN" ]; then
  echo "Бинарь не собран. Сначала: cd src-tauri && ~/.cargo/bin/cargo build"
  exit 1
fi
exec "$BIN"
