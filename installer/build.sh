#!/usr/bin/env bash
# Build ../setup_abraham.msi from Linux or WSL, and sign it when ABRAHAM_SIGN is set.
# Needs Rust and Debian or Ubuntu (for apt-get download). Fetches the zig linker, wixl (msitools) and,
# when signing, jsign (needs Java) into target/build-tools on first run, without sudo.
#
# Signing: set ABRAHAM_SIGN to jsign's options for your certificate. Both the setup program inside the
# MSI and the MSI itself are signed and timestamped. For example:
#   A .pfx file:
#     ABRAHAM_SIGN='--storetype PKCS12 --keystore cert.pfx --storepass PASSWORD --tsaurl http://timestamp.sectigo.com'
#   Azure Trusted Signing (token from: az account get-access-token --resource https://codesigning.azure.net):
#     ABRAHAM_SIGN='--storetype TRUSTEDSIGNING --keystore eus.codesigning.azure.net --storepass TOKEN
#                   --alias ACCOUNT/PROFILE --tsaurl http://timestamp.acs.microsoft.com'
# See https://ebourg.github.io/jsign/ for hardware tokens, cloud key vaults and other options.
set -euo pipefail
cd "$(dirname "$0")"
TOOLS=$PWD/target/build-tools
JSIGN_VERSION=7.7
VERSION=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)
EXE=target/x86_64-pc-windows-gnu/release/abraham_setup.exe
MSI=../setup_abraham.msi

# ------------------------------------------------------------ the setup program
rustup target add x86_64-pc-windows-gnu >/dev/null
if [ ! -x "$TOOLS/bin/cargo-zigbuild" ]; then
  uv venv -q "$TOOLS"
  uv pip install -q -p "$TOOLS/bin/python" cargo-zigbuild ziglang
fi
PATH="$TOOLS/bin:$PATH" cargo-zigbuild build --release --target x86_64-pc-windows-gnu

sign() {
  [ -n "${ABRAHAM_SIGN:-}" ] || return 0
  if [ ! -f "$TOOLS/jsign-$JSIGN_VERSION.jar" ]; then
    curl -fsSL -o "$TOOLS/jsign-$JSIGN_VERSION.jar" "https://repo1.maven.org/maven2/net/jsign/jsign/$JSIGN_VERSION/jsign-$JSIGN_VERSION.jar"
  fi
  # shellcheck disable=SC2086  # ABRAHAM_SIGN is a list of options
  java -jar "$TOOLS/jsign-$JSIGN_VERSION.jar" --name Abraham --url https://github.com/maarivera/abraham $ABRAHAM_SIGN "$1"
  echo "Signed $1"
}
sign "$EXE"

# ------------------------------------------------------------ the MSI
WIXL=$(command -v wixl || true)
if [ -z "$WIXL" ]; then
  WIXL=$TOOLS/msitools/usr/bin/wixl
  if [ ! -x "$WIXL" ]; then
    echo "Fetching wixl (msitools)…"
    debs=$(mktemp -d)
    (cd "$debs" && apt-get download -q wixl wixl-data msitools libmsi-1.0-0 libgcab-1.0-0 libgsf-1-114 libgsf-1-common >/dev/null)
    for d in "$debs"/*.deb; do dpkg -x "$d" "$TOOLS/msitools"; done
    rm -rf "$debs"
  fi
  export LD_LIBRARY_PATH="$(echo "$TOOLS"/msitools/usr/lib/*-linux-gnu)${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi
"$WIXL" -a x64 -D Version="$VERSION" -o "$MSI" abraham.wxs
sign "$MSI"
echo "Built $(cd .. && pwd)/setup_abraham.msi, version $VERSION ($(du -k "$MSI" | cut -f1) KB)${ABRAHAM_SIGN:+, signed}"
[ -n "${ABRAHAM_SIGN:-}" ] || echo "Not signed: set ABRAHAM_SIGN to sign it (see the top of this script)."
