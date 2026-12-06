#!/bin/sh
# Run a command in a node container in the stack's pod (no network), with the repo at /w and the WebUI static data
# at /static. Usage: podman/node.sh <command...>
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(dirname "$here")"
static="${PYRI_WEBUI_STATIC:-/tmp/pyri-integration-tests-webui-static}"
exec podman run --rm --pod pyri-vscode-stack -v "$repo:/w:Z" -v "$static:/static:ro,Z" -w /w \
    docker.io/library/node:22-bookworm-slim "$@"
