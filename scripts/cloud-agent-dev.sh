#!/usr/bin/env bash
# Launch the Electron + Vite dev server on Linux (Cursor Cloud Agent).
#
# The package.json "dev" script first runs scripts/compile-unlock.cjs, which
# compiles a Windows-only helper (roblox-unlock.exe) with csc.exe and cannot run
# on Linux. That helper is only used at runtime on Windows, so for Linux
# development we invoke electron-vite directly and skip that step.
set -euo pipefail

cd "$(dirname "$0")/.."

# Electron's Chromium sandbox cannot initialize as an unprivileged user inside a
# container; disable it for local development only.
export ELECTRON_DISABLE_SANDBOX="${ELECTRON_DISABLE_SANDBOX:-1}"

# Electron needs an X display. Use the one provided by the environment (the
# computer-use desktop is :1); otherwise fall back to a headless Xvfb display.
if [ -z "${DISPLAY:-}" ]; then
  if [ -e /tmp/.X11-unix/X1 ]; then
    export DISPLAY=":1"
  else
    echo "No DISPLAY found; starting a headless Xvfb on :99"
    Xvfb :99 -screen 0 1280x800x24 >/tmp/xvfb.log 2>&1 &
    export DISPLAY=":99"
    sleep 1
  fi
fi

echo "Starting electron-vite dev on DISPLAY=$DISPLAY"
exec npx electron-vite dev
