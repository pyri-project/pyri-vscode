#!/bin/sh
# Step 4 test: start test/mirror_server.mjs in a node container in the stack's pod, then run test/test_mirror.py with
# Playwright (the pyri-integration-tests browser image) in the same pod. Needs podman/stack.sh start.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(dirname "$here")"
out="${OUT:-/tmp/pyri-vscode-mirror-test}"
mkdir -p "$out"
podman rm -f pyri-vscode-mirror >/dev/null 2>&1 || true
podman run -d --name pyri-vscode-mirror --pod pyri-vscode-stack -v "$repo:/w:Z" -w /w \
    docker.io/library/node:22-bookworm-slim node --import ./spike/catch.mjs test/mirror_server.mjs >/dev/null
trap 'podman logs pyri-vscode-mirror > "$out/mirror_server.txt" 2>&1; podman rm -f pyri-vscode-mirror >/dev/null' EXIT
i=0
until podman logs pyri-vscode-mirror 2>&1 | grep -q "MIRROR SERVER READY"; do
    [ "$(podman inspect -f '{{.State.Running}}' pyri-vscode-mirror)" = "true" ] || { podman logs pyri-vscode-mirror; exit 1; }
    i=$((i + 1)); [ $i -lt 120 ] || { echo "Timed out" >&2; exit 1; }
    sleep 1
done
podman run --rm --pod pyri-vscode-stack -v "$repo/test:/t:ro,Z" -v "$out:/out:Z" -e HOME=/tmp \
    localhost/pyri-integration-tests:py3.14-browser \
    python -m pytest -v -p no:cacheprovider /t/test_mirror.py "$@"
echo "Screenshots and logs: $out"
