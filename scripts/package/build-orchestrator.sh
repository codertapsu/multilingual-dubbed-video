#!/usr/bin/env bash
#
# scripts/package/build-orchestrator.sh — Freeze the Node orchestrator into a
# single self-contained executable sidecar: `videodubber-orchestrator`.
#
# Output:
#     apps/desktop/src-tauri/binaries/videodubber-orchestrator-<target-triple>[.exe]
#
# Approach: Node SEA (Single Executable Application — official, no extra runtime
# deps). We:
#   1. `pnpm --filter @videodubber/node-orchestrator build` (tsc -> dist).
#   2. esbuild-bundle dist/server.js (+ its workspace deps @videodubber/shared and
#      @videodubber/media-worker, which are pure JS) into ONE CommonJS file.
#   3. `node --experimental-sea-config scripts/package/sea-config.json` -> a V8
#      blob, then copy the `node` binary and inject the blob with postject.
#
# Why SEA over @yao-pkg/pkg? SEA is built into Node 20+, needs no external tool,
# and tracks the exact Node version the repo already requires. (`@yao-pkg/pkg`
# is a fine alternative; if you prefer it, replace steps 2-3 with
# `pkg dist/server.js --targets node20-<os>-<arch> --output ...`.)
#
# Prerequisites: node >=20.11 (SEA + the bundled blob API), pnpm, and a completed
# `pnpm install` — esbuild and postject are taken from node_modules at the versions
# package.json pins. Nothing here fetches from the registry: a release must be
# buildable offline and must not silently adopt a newer bundler than the one that
# was reviewed.
#
# Env knobs
# ---------
#   TARGET_TRIPLE   Override the auto-detected Rust host triple.
#   NODE_BIN        Path to the node binary to base the SEA on (default: the
#                   pinned Node from fetch-node.sh; an explicit one must be
#                   the same version).
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." >/dev/null 2>&1 && pwd)"
BIN_DIR="${REPO_ROOT}/apps/desktop/src-tauri/binaries"
SEA_DIR="${BIN_DIR}/.sea"
ORCH_DIR="${REPO_ROOT}/packages/node-orchestrator"

resolve_triple() {
  if [[ -n "${TARGET_TRIPLE:-}" ]]; then echo "${TARGET_TRIPLE}"; return; fi
  if command -v rustc >/dev/null 2>&1; then rustc -Vv | sed -n 's/^host: //p'; return; fi
  echo "ERROR: rustc not found and TARGET_TRIPLE not set." >&2; exit 1
}

TRIPLE="$(resolve_triple)"
EXE_SUFFIX=""
case "${TRIPLE}" in *windows*) EXE_SUFFIX=".exe" ;; esac

# The PINNED Node (pinned-downloads.json, fetch-node.sh), never whatever is on
# PATH: this binary is the backend's runtime. PATH gave Windows builds 24.15.0,
# whose libuv killed the backend now and then with a silent 0xC0000409 on a TCP
# connect (2026-11-28/29), and under nvm it is whichever node is selected. An
# explicit NODE_BIN must be that same version.
PINNED_NODE="$(node -e 'console.log(require(process.argv[1]).node.version)' "${SCRIPT_DIR}/pinned-downloads.json")"
if [[ -z "${NODE_BIN:-}" ]]; then
  NODE_BIN="$(TARGET_TRIPLE="${TRIPLE}" bash "${SCRIPT_DIR}/fetch-node.sh")"
fi
if [[ -z "${NODE_BIN}" ]]; then echo "ERROR: fetch-node.sh returned no node path." >&2; exit 1; fi
if [[ "$("${NODE_BIN}" --version)" != "v${PINNED_NODE}" ]]; then
  echo "ERROR: NODE_BIN ${NODE_BIN} is $("${NODE_BIN}" --version); the orchestrator is built on the" >&2
  echo "       pinned v${PINNED_NODE} (scripts/package/pinned-downloads.json). Unset NODE_BIN to use it." >&2
  exit 1
fi

echo "==> Building orchestrator sidecar (Node SEA)"
echo "    node:    ${NODE_BIN} ($("${NODE_BIN}" --version))"
echo "    triple:  ${TRIPLE}"
# Start from an EMPTY scratch dir. Without this, a failed esbuild leaves the
# PREVIOUS build's orchestrator.cjs in place and step 3 happily turns that stale
# bundle into a blob — shipping last week's orchestrator with no sign anything
# went wrong. `set -e` covers the failure here, but not a re-run that skips
# step 2, and the .ps1 twin had no exit-code checks at all.
rm -rf "${SEA_DIR}"
mkdir -p "${SEA_DIR}"

# 1. Compile the orchestrator + its workspace deps to dist/.
echo "==> [1/4] pnpm build (orchestrator + deps)"
# The MCP server ships inside the same binary (`--mcp`), so build it too.
( cd "${REPO_ROOT}" && pnpm --filter @videodubber/node-orchestrator... --filter @videodubber/mcp-server... build )

# The build stamp GET /health reports (read by orchestrator-entry.mjs). Without
# it every shipped build said version "unknown". A JSON file the entry imports,
# like the PowerShell twin (a JSON --define does not survive esbuild.cmd quoting).
STAMP_VERSION="$(node -p "require('${REPO_ROOT}/apps/desktop/src-tauri/tauri.conf.json').version")"
STAMP_COMMIT="$(git -C "${REPO_ROOT}" rev-parse --short=7 HEAD 2>/dev/null || true)"
if [ -n "${STAMP_COMMIT}" ] && [ -n "$(git -C "${REPO_ROOT}" status --porcelain --untracked-files=no 2>/dev/null)" ]; then
  STAMP_COMMIT="${STAMP_COMMIT}-dirty"
fi
node -e '
  const [version, commit, out] = process.argv.slice(1);
  const stamp = { version, builtAt: new Date().toISOString().replace(/\.\d+Z$/, "Z") };
  if (commit) stamp.commit = commit;
  require("fs").writeFileSync(out, JSON.stringify(stamp, null, 2) + "\n");
' "${STAMP_VERSION}" "${STAMP_COMMIT}" "${SCRIPT_DIR}/build-stamp.json"
echo "    build stamp: ${STAMP_VERSION}${STAMP_COMMIT:+ (${STAMP_COMMIT})}"

# 2. Bundle dist/server.js into a single CJS file with esbuild.
#    --platform=node keeps Node built-ins external; we bundle the JS workspace
#    deps in. fastify/@fastify/cors are pure JS and bundle cleanly.
echo "==> [2/4] esbuild bundle -> orchestrator.cjs"
BUNDLE="${SEA_DIR}/orchestrator.cjs"
# Invoke esbuild's real package bin, NOT pnpm's node_modules/.bin/esbuild wrapper:
# once esbuild's postinstall runs it swaps bin/esbuild for the native binary, but
# pnpm's wrapper still `node`-launches it (→ "SyntaxError: Invalid or unexpected
# token"). The package bin runs correctly whether it's the JS shim or the binary.
ESBUILD_BIN="${REPO_ROOT}/node_modules/esbuild/bin/esbuild"
( cd "${REPO_ROOT}" && "${ESBUILD_BIN}" "${SCRIPT_DIR}/orchestrator-entry.mjs" \
    --bundle \
    --platform=node \
    --format=cjs \
    --target=node20 \
    --outfile="${BUNDLE}" \
    --banner:js="// VideoDubber orchestrator — bundled for Node SEA. Do not edit." )

# 3. Generate the SEA blob from the bundle.
echo "==> [3/4] node --experimental-sea-config -> orchestrator.blob"
( cd "${REPO_ROOT}" && "${NODE_BIN}" --experimental-sea-config "${SCRIPT_DIR}/sea-config.json" )

# 4. Copy the node binary and inject the blob with postject.
echo "==> [4/4] inject blob into node copy (postject)"
OUT="${BIN_DIR}/videodubber-orchestrator-${TRIPLE}${EXE_SUFFIX}"
cp -f "${NODE_BIN}" "${OUT}"

# macOS: remove the existing signature before injecting; re-sign ad-hoc after.
case "${TRIPLE}" in
  *apple-darwin*)
    codesign --remove-signature "${OUT}" || true
    ;;
esac

"${REPO_ROOT}/node_modules/.bin/postject" "${OUT}" NODE_SEA_BLOB "${SEA_DIR}/orchestrator.blob" \
  --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2 \
  $( [[ "${TRIPLE}" == *apple-darwin* ]] && echo "--macho-segment-name NODE_SEA" )

case "${TRIPLE}" in
  *apple-darwin*)
    # Ad-hoc re-sign so the binary runs locally; CI re-signs with the real
    # Developer ID via tauri-action's bundling/notarization step.
    codesign --sign - "${OUT}" || true
    ;;
esac

chmod +x "${OUT}" || true

# Prove the injection actually happened. The output path exists either way (it is
# a copy of the node binary made a few lines above), so "the file is there" proves
# nothing.
#
# Do NOT prove it by comparing sizes on macOS: `codesign --remove-signature` above
# strips ~1 MB of __LINKEDIT code-directory hashes out of the copy BEFORE postject
# adds the blob, so the net growth is only the blob minus the signature. Measured
# on 0.9.0: node 120,965,360 -> orchestrator 121,949,984, i.e. a 984 KB margin on
# a 121 MB file for a 1.9 MB blob. A slightly larger node signature (or a slightly
# smaller bundle) flips that comparison and fails a perfectly good build with the
# words "the SEA blob was not injected", which is the worst possible diagnosis.
# postject's --macho-segment-name gives us an exact answer instead: the segment
# exists iff the blob went in (`otool -l` on a bare node reports zero matches).
out_size="$(wc -c < "${OUT}" | tr -d ' ')"
node_size="$(wc -c < "${NODE_BIN}" | tr -d ' ')"
blob_size="$(wc -c < "${SEA_DIR}/orchestrator.blob" | tr -d ' ')"
case "${TRIPLE}" in
  *apple-darwin*)
    if ! otool -l "${OUT}" 2>/dev/null | grep -q 'segname NODE_SEA'; then
      echo "ERROR: ${OUT} has no NODE_SEA segment — postject did not inject the blob." >&2
      echo "       This would ship a bare node as the orchestrator (a REPL, not :5100)." >&2
      exit 1
    fi
    ;;
  *)
    # ELF/PE: nothing is stripped between the copy and the injection, so growth is
    # a sound proof and needs no platform tooling.
    if [[ "${out_size}" -le "${node_size}" ]]; then
      echo "ERROR: postject left ${OUT} the same size as the node binary (${out_size} <= ${node_size})." >&2
      echo "       The SEA blob was not injected; this would ship a bare node as the orchestrator." >&2
      exit 1
    fi
    ;;
esac

echo ""
echo "==> Orchestrator sidecar built:"
# Report the BLOB's size, not (out - node): on macOS that difference is the blob
# minus the stripped signature and rounds to "0 MB", which reads like a failure.
echo "    -> ${OUT} ($(( out_size / 1024 / 1024 )) MB, node + a $(( blob_size / 1024 )) KB SEA blob)"
