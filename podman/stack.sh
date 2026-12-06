#!/bin/sh
# Start (or stop) the PyRI stack for the prototype in a podman pod with no network access:
# the mini training sim, pyri-core with all services and pyri-webui-server on :8000, and the sim devices added.
# Node containers then join the pod (podman/node.sh) and reach the services on localhost.
#
# Reuses pyri-integration-tests' browser image and its WebUI static data directory (run
# pyri-integration-tests/podman/run_tests.sh --browser once to set them up).
#
# Usage: podman/stack.sh start|stop|logs
# Environment: PYRI_SRC_DIR (default /home/wasonj/pyri/software), PYRI_WEBUI_STATIC
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
src="${PYRI_SRC_DIR:-/home/wasonj/pyri/software}"
static="${PYRI_WEBUI_STATIC:-/tmp/pyri-integration-tests-webui-static}"
image="localhost/pyri-integration-tests:py3.14-browser"
pod=pyri-vscode-stack
out=/tmp/pyri-vscode-stack-logs

PACKAGES="pyri-common pyri-variable-storage pyri-device-manager pyri-devices-states pyri-sandbox pyri-program-master
pyri-robotics pyri-vision pyri-core robotraconteur-mini-training-sim pyri-webui-resources pyri-webui-server
pyri-integration-tests"

case "${1:-start}" in
stop)
    podman pod rm -f -t 30 "$pod" >/dev/null 2>&1 || true
    exit 0 ;;
logs)
    exec podman logs "$pod-stack" ;;
start) ;;
*) echo "Usage: $0 start|stop|logs" >&2; exit 2 ;;
esac

podman pod rm -f "$pod" >/dev/null 2>&1 || true
podman pod create --name "$pod" --network none >/dev/null
mkdir -p "$out"
mounts=""
for p in $PACKAGES; do mounts="$mounts -v $src/$p:/src/$p:ro,Z"; done
# shellcheck disable=SC2086
podman run -d --name "$pod-stack" --pod "$pod" --shm-size=1g $mounts -v "$here/stack.py:/stack.py:ro,Z" \
    -v "$static:/static:ro,Z" -v "$out:/out:Z" -e PYRI_WEBUI_STATIC_DATA_DIR=/static -e PACKAGES="$PACKAGES" \
    "$image" sh -euc '
        mkdir -p /work
        for p in $PACKAGES; do cp -r "/src/$p" "/work/$p"; rm -rf "/work/$p/build" "/work/$p/.git"; done
        cd /work
        pip install --quiet --root-user-action=ignore --disable-pip-version-check --no-index --no-deps \
            --no-build-isolation $(for p in $PACKAGES; do echo "./$p"; done)
        exec python -u /stack.py' >/dev/null

echo "Waiting for the stack (logs: $out)"
i=0
until podman logs "$pod-stack" 2>&1 | grep -q "STACK READY"; do
    if [ "$(podman inspect -f '{{.State.Running}}' "$pod-stack")" != "true" ]; then
        podman logs "$pod-stack" 2>&1 | tail -30; echo "The stack container exited" >&2; exit 1
    fi
    i=$((i + 1)); [ $i -lt 300 ] || { echo "Timed out" >&2; exit 1; }
    sleep 1
done
echo "Stack ready in pod $pod"
