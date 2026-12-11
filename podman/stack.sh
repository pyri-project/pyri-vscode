#!/bin/sh
# Start (or stop) the PyRI stack for the extension's tests in a podman pod with no network access:
# the mini training sim, pyri-core with all services and pyri-webui-server on :8000, and the sim devices added.
# Node containers then join the pod (podman/node.sh) and reach the services on localhost.
#
# Reuses pyri-integration-tests' browser image (with the simulator) and its WebUI static data directory: run
# pyri-integration-tests/podman/run_tests.sh --browser once to set them up, and again after changing a browser package.
#
# Usage: [PUBLISH=1] [DEBUGPY_SANDBOX=1] podman/stack.sh start|stop|logs
# DEBUGPY_SANDBOX=1: run the sandbox under debugpy (pyri-core --debugpy-service sandbox:5678), with the sandbox
# function plugin of test/debugpy_plugin, for the VS Code test of a plugin developer's debugger (run_vscode_test.sh
# with DEBUGPY_SANDBOX=1)
# Environment: PYRI_SRC_DIR (default: the parent of this repository, a workspace with the repositories of pyri.repos
# in pyri-core), PYRI_WEBUI_STATIC
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
src="${PYRI_SRC_DIR:-$(dirname "$(dirname "$here")")}"
static="${PYRI_WEBUI_STATIC:-/tmp/pyri-integration-tests-webui-static}"
image="localhost/pyri-integration-tests:py3.14-browser"
pod=pyri-vscode-stack
out=/tmp/pyri-vscode-stack-logs

PACKAGES="pyri-common pyri-variable-storage pyri-device-manager pyri-devices-states pyri-sandbox pyri-program-master
pyri-robotics pyri-vision pyri-core pyri-webui-resources pyri-webui-server pyri-integration-tests robotraconteur_json_python"

# The folder of a package: in one of the multi-package repositories (pyri-core, pyri-robotics, pyri-vision), or a
# repository of its own (pyri-integration-tests), as in pyri-integration-tests/podman/run_tests.sh
package_dir() {
    for d in "$src/pyri-core/$1" "$src/pyri-robotics/$1" "$src/pyri-vision/$1" "$src/$1"; do
        if [ -f "$d/pyproject.toml" ]; then
            echo "$d"
            return
        fi
    done
    echo "Package $1 not found in $src (expected the repositories of pyri.repos in pyri-core)" >&2
    exit 1
}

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
# PUBLISH=1: publish the stack's ports on 127.0.0.1 (the WebUI on http://localhost:8000/, the pyri-core services
# and the sim's robot, gripper and camera), for VS Code on the host. Default: the pod has no network.
PORTS="8000 52511 52521 55906 55916 55917 55918 55919 55920 55921 59823 59901 59902 59903 59905 59906"
if [ "${PUBLISH:-0}" = 1 ]; then
    # shellcheck disable=SC2046
    podman pod create --name "$pod" $(for p in $PORTS; do echo "-p 127.0.0.1:$p:$p"; done) >/dev/null
else
    podman pod create --name "$pod" --network none >/dev/null
fi
mkdir -p "$out"
mounts=""
for p in $PACKAGES; do mounts="$mounts -v $(package_dir "$p"):/src/$p:ro,Z"; done
# shellcheck disable=SC2086
if [ "${DEBUGPY_SANDBOX:-0}" = 1 ]; then
    # The same path as in the VS Code test container (the repository at /w), so breakpoints match
    mounts="$mounts -v $(dirname "$here")/test/debugpy_plugin:/w/test/debugpy_plugin:ro,Z -e PYRI_STACK_DEBUGPY=1"
fi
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
