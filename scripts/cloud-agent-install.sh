#!/usr/bin/env bash
# Idempotent bootstrap for the Cursor Cloud Agent (Linux) development environment.
# The app normally targets Windows; this only prepares what is needed to run the
# Electron + Vite dev server on Linux for development/preview.
set -euo pipefail

cd "$(dirname "$0")/.."

# Project dependencies (Electron, Vite, React, TypeScript, ...).
npm install

# The debug monitor lives under src/debug and electron/debug. It is a local-only
# dev tool and is intentionally gitignored, so a fresh clone does not contain it.
# The renderer statically references ./debug/DebugDrawer via a lazy import, and
# Vite fails to resolve it when the file is absent. Recreate a no-op stub so the
# renderer builds and runs. The real debug bundle, when present, overrides this.
mkdir -p src/debug
if [ ! -f src/debug/DebugDrawer.tsx ]; then
  cat > src/debug/DebugDrawer.tsx <<'EOF'
// Auto-generated no-op stub (gitignored). The real local-only debug drawer,
// when present, replaces this file. Keeps the renderer buildable on fresh clones.
export default function DebugDrawer(_props: { open: boolean; onClose: () => void }) {
  return null;
}
EOF
fi

echo "Cloud Agent install complete."
