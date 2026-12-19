#!/usr/bin/env bash
# Run inside WSL by the Windows installer (setup_abraham.msi): get Abraham into ~/abraham, then run its setup.sh.
#   bash wsl_setup.sh BRANCH [setup.sh options...]
# An empty BRANCH installs main, or keeps the branch an existing copy is on.
set -euo pipefail
BRANCH=${1:-}
shift || true
REPO=https://github.com/maarivera/abraham.git
DIR="$HOME/abraham"

step() { printf '\n\033[36m==>\033[0m \033[1m%s\033[0m\n' "$*"; }
warn() { printf '\033[33mWarning:\033[0m %s\n' "$*"; }

need=()
command -v git >/dev/null 2>&1 || need+=(git)
command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1 || need+=(curl)
[ -e /etc/ssl/certs/ca-certificates.crt ] || need+=(ca-certificates)
if [ ${#need[@]} -gt 0 ]; then
  command -v apt-get >/dev/null 2>&1 || { echo "Please install ${need[*]} in this Linux, then run \"Abraham Setup\" from the Start menu again." >&2; exit 1; }
  step "Installing ${need[*]}"
  if [ "$(id -u)" = 0 ]; then
    apt-get update && apt-get install -y "${need[@]}"
  else
    echo "Linux may ask for the password you chose for Ubuntu (typing it shows nothing)."
    sudo apt-get update && sudo apt-get install -y "${need[@]}"
  fi
fi

update() {
  [ -n "$BRANCH" ] || { git -C "$DIR" pull -q --ff-only; return; }
  git -C "$DIR" fetch -q origin "$BRANCH" || return 1
  git -C "$DIR" checkout -q "$BRANCH" 2>/dev/null || git -C "$DIR" checkout -q -b "$BRANCH" "origin/$BRANCH" || return 1
  git -C "$DIR" merge -q --ff-only "origin/$BRANCH"
}

if [ -d "$DIR/.git" ]; then
  step "Updating Abraham in ~/abraham"
  update || warn "Couldn't update ~/abraham (it may have local changes); installing the copy that's there."
elif [ -e "$DIR" ]; then
  step "Using the existing ~/abraham folder"
  echo "It isn't a git copy, so it isn't updated."
else
  step "Downloading Abraham into ~/abraham"
  git clone --branch "${BRANCH:-main}" "$REPO" "$DIR"
fi

ABRAHAM_FROM_WINDOWS=1 bash "$DIR/setup.sh" "$@"
