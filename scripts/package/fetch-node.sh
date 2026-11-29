#!/usr/bin/env bash
#
# scripts/package/fetch-node.sh — Fetch the PINNED Node.js the orchestrator
# sidecar is built on, verify it, and print its path (the only line on stdout).
#
# The orchestrator sidecar is a Node SEA: this node both makes the blob and is
# the binary the blob is injected into, so its version IS the backend's runtime.
# The build used whatever node was on PATH until 2026-11-29, and Windows builds
# shipped 24.15.0. Its libuv passed RtlGetVersion an OSVERSIONINFOW whose size
# field was never set, on every TCP connect; now and then Windows wrote past it
# onto the stack cookie and the backend died with a silent 0xC0000409 (see the
# "node" entry of pinned-downloads.json). Pinned, the runtime is a reviewable
# diff like every other bundled binary, and macOS builds stop depending on which
# node nvm happens to select.
#
# The download is cached under apps/desktop/src-tauri/binaries/.node and checked
# against its sha256 on every run. Progress goes to stderr.
#
# Environment:
#   TARGET_TRIPLE   Override the auto-detected Rust host triple.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
CACHE_ROOT="${REPO_ROOT}/apps/desktop/src-tauri/binaries/.node"
PINS_FILE="${SCRIPT_DIR}/pinned-downloads.json"

TRIPLE="${TARGET_TRIPLE:-}"
if [[ -z "${TRIPLE}" ]]; then
  command -v rustc >/dev/null 2>&1 || { echo "ERROR: rustc not found and TARGET_TRIPLE not set." >&2; exit 1; }
  TRIPLE="$(rustc -Vv | awk '/^host:/ {print $2}')"
fi

# Any node can READ the pins (the build needs one for pnpm anyway); only the
# pinned one is handed on.
command -v node >/dev/null 2>&1 || { echo "ERROR: node is required to read $(basename "${PINS_FILE}")." >&2; exit 1; }
read -r VERSION URL SHA < <(node -e '
  const pins = require(process.argv[1]).node;
  const t = process.argv[2];
  if (!pins) { console.error("pinned-downloads.json has no \"node\" entry."); process.exit(1); }
  if (!pins[t]) { console.error(`pinned-downloads.json pins no Node ${pins.version} for ${t}.`); process.exit(1); }
  console.log(pins.version, pins[t].url, pins[t].sha256);
' "${PINS_FILE}" "${TRIPLE}")

CACHE="${CACHE_ROOT}/v${VERSION}-${TRIPLE}"
mkdir -p "${CACHE}"
FILE="${CACHE}/${URL##*/}"

sha_of() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'; else sha256sum "$1" | awk '{print $1}'; fi
}

if [[ ! -f "${FILE}" ]] || [[ "$(sha_of "${FILE}")" != "${SHA}" ]]; then
  echo "==> Downloading Node ${VERSION} for ${TRIPLE}" >&2
  echo "    ${URL}" >&2
  rm -f "${FILE}.partial"
  curl -fsSL --retry 3 -o "${FILE}.partial" "${URL}"
  actual="$(sha_of "${FILE}.partial")"
  if [[ "${actual}" != "${SHA}" ]]; then
    rm -f "${FILE}.partial"
    echo "ERROR: Node ${VERSION} for ${TRIPLE} failed its checksum." >&2
    echo "       expected ${SHA}" >&2
    echo "       actual   ${actual}" >&2
    echo "       Refresh the \"node\" entry of scripts/package/pinned-downloads.json from" >&2
    echo "       https://nodejs.org/dist/v${VERSION}/SHASUMS256.txt." >&2
    exit 1
  fi
  mv -f "${FILE}.partial" "${FILE}"
fi
echo "    sha256 OK (Node ${VERSION} ${TRIPLE})" >&2

case "${FILE}" in
  *.exe)
    NODE="${FILE}"
    ;;
  *.tar.gz)
    NODE="${CACHE}/node-v${VERSION}/bin/node"
    if [[ ! -x "${NODE}" ]]; then
      rm -rf "${CACHE}/node-v${VERSION}" "${CACHE}"/node-v"${VERSION}"-*/
      tar -xzf "${FILE}" -C "${CACHE}"
      unpacked="$(find "${CACHE}" -maxdepth 1 -type d -name "node-v${VERSION}-*" | head -1)"
      [[ -n "${unpacked}" ]] || { echo "ERROR: the Node archive held no node-v${VERSION}-* folder." >&2; exit 1; }
      mv "${unpacked}" "${CACHE}/node-v${VERSION}"
    fi
    ;;
  *)
    echo "ERROR: unexpected Node artifact ${FILE}." >&2
    exit 1
    ;;
esac

reported="$("${NODE}" --version)"
if [[ "${reported}" != "v${VERSION}" ]]; then
  echo "ERROR: ${NODE} reports ${reported}, not the pinned v${VERSION}." >&2
  exit 1
fi
echo "${NODE}"
