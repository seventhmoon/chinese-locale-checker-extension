#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DIST_DIR="${REPO_ROOT}/dist"
VERSION="$(node -p "require('${REPO_ROOT}/manifest.json').version")"
OUT_ZIP="${DIST_DIR}/corrector-ai-v${VERSION}.zip"

mkdir -p "${DIST_DIR}"
rm -f "${OUT_ZIP}"

cd "${REPO_ROOT}"
zip -r -X "${OUT_ZIP}" \
  manifest.json \
  LICENSE \
  _locales \
  background \
  content \
  core \
  data \
  icons \
  offscreen \
  popup \
  sidepanel \
  -x "*.DS_Store" \
  -x "*/.DS_Store" \
  -x "__MACOSX/*" \
  -x "*/._*" \
  -x "*.map" \
  -x "Thumbs.db"

SIZE_HUMAN="$(du -h "${OUT_ZIP}" | cut -f1 | tr -d ' ')"
echo "Packaged Chrome Web Store upload archive: ${OUT_ZIP} (${SIZE_HUMAN})"
