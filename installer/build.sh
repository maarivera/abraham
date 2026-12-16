#!/usr/bin/env bash
# Build ../setup_abraham.exe from Linux or WSL (needs Rust; fetches the zig linker on first run).
set -euo pipefail
cd "$(dirname "$0")"
rustup target add x86_64-pc-windows-gnu >/dev/null
TOOLS=target/build-tools
if [ ! -x "$TOOLS/bin/cargo-zigbuild" ]; then
  uv venv -q "$TOOLS"
  uv pip install -q -p "$TOOLS/bin/python" cargo-zigbuild ziglang
fi
PATH="$PWD/$TOOLS/bin:$PATH" cargo-zigbuild build --release --target x86_64-pc-windows-gnu
cp target/x86_64-pc-windows-gnu/release/setup_abraham.exe ../setup_abraham.exe
echo "Built $(cd .. && pwd)/setup_abraham.exe ($(du -k ../setup_abraham.exe | cut -f1) KB)"
